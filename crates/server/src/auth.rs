use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use uuid::Uuid;
use wireyn_protocol::now;

const PAIRING_TTL_SECS: i64 = 300;

pub const SCOPE_CHAT: &str = "chat";
pub const SCOPE_ACTIVITY: &str = "activity";
pub const SCOPE_APPROVE: &str = "approve";
pub const SCOPE_DEVICES_READ: &str = "devices:read";
pub const SCOPE_DEVICES_MANAGE: &str = "devices:manage";
pub const SCOPE_CLIENTS_MANAGE: &str = "clients:manage";

pub const ALL_SCOPES: &[&str] = &[
    SCOPE_CHAT,
    SCOPE_ACTIVITY,
    SCOPE_APPROVE,
    SCOPE_DEVICES_READ,
    SCOPE_DEVICES_MANAGE,
    SCOPE_CLIENTS_MANAGE,
];

pub const DEFAULT_MOBILE_SCOPES: &[&str] = &[
    SCOPE_CHAT,
    SCOPE_ACTIVITY,
    SCOPE_APPROVE,
    SCOPE_DEVICES_READ,
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Principal {
    Owner,
    Client { id: String, scopes: Vec<String> },
}

impl Principal {
    pub fn has_scope(&self, scope: &str) -> bool {
        match self {
            Self::Owner => true,
            Self::Client { scopes, .. } => scopes.iter().any(|s| s == scope),
        }
    }

    pub fn require(&self, scope: &str) -> Result<(), crate::error::ApiError> {
        if self.has_scope(scope) {
            Ok(())
        } else {
            Err(crate::error::ApiError::forbidden(format!(
                "missing required scope: {scope}"
            )))
        }
    }

    /// Recheck delayed work under the same database lock as the operation.
    pub fn require_live(&self, db: &Connection, scope: &str) -> Result<(), crate::error::ApiError> {
        self.require(scope)?;
        if let Self::Client { id, .. } = self
            && !client_has_scope(db, id, scope).map_err(crate::error::ApiError::internal)?
        {
            return Err(crate::error::ApiError::forbidden(
                "client authorization expired",
            ));
        }
        Ok(())
    }

    pub fn is_owner(&self) -> bool {
        matches!(self, Self::Owner)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ClientInfo {
    pub client_id: String,
    pub name: String,
    pub scopes: Vec<String>,
    pub revoked: bool,
    pub last_seen: i64,
    pub created_at: i64,
}

pub fn constant_time_hash_eq(a: &[u8; 32], b: &[u8; 32]) -> bool {
    a.ct_eq(b).into()
}

pub fn validate_scopes(scopes: &[String]) -> Result<Vec<String>> {
    ensure!(!scopes.is_empty(), "scopes must not be empty");
    let mut out = Vec::with_capacity(scopes.len());
    for scope in scopes {
        ensure!(
            ALL_SCOPES.contains(&scope.as_str()),
            "unsupported scope: {scope}"
        );
        if !out.contains(scope) {
            out.push(scope.clone());
        }
    }
    Ok(out)
}

fn digest(secret: &str) -> String {
    format!("{:x}", Sha256::digest(secret.as_bytes()))
}

pub fn init(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS devices (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            token_hash TEXT NOT NULL UNIQUE,
            revoked INTEGER NOT NULL DEFAULT 0,
            last_seen INTEGER NOT NULL DEFAULT 0,
            instance_id TEXT NOT NULL DEFAULT '',
            capabilities TEXT NOT NULL DEFAULT '[]'
        );
        CREATE TABLE IF NOT EXISTS pairing_codes (
            code_hash TEXT PRIMARY KEY,
            expires_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS clients (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            token_hash TEXT NOT NULL UNIQUE,
            scopes TEXT NOT NULL,
            revoked INTEGER NOT NULL DEFAULT 0,
            last_seen INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS client_pairing_codes (
            code_hash TEXT PRIMARY KEY,
            scopes TEXT NOT NULL,
            expires_at INTEGER NOT NULL
        );",
    )?;
    Ok(())
}

pub fn issue_client(db: &Connection, scopes: &[String]) -> Result<(String, Vec<String>, i64)> {
    let valid = validate_scopes(scopes)?;
    let now_ts = now();
    let expires_at = now_ts + PAIRING_TTL_SECS;
    db.execute(
        "DELETE FROM client_pairing_codes WHERE expires_at <= ?1",
        [now_ts],
    )?;
    let code = Uuid::new_v4().simple().to_string();
    db.execute(
        "INSERT INTO client_pairing_codes (code_hash, scopes, expires_at) VALUES (?1, ?2, ?3)",
        params![digest(&code), serde_json::to_string(&valid)?, expires_at],
    )?;
    Ok((code, valid, expires_at))
}

pub fn pair_client(db: &mut Connection, code: &str, name: &str) -> Result<(ClientInfo, String)> {
    let now_ts = now();
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let scopes_json: String = tx
        .query_row(
            "DELETE FROM client_pairing_codes WHERE code_hash = ?1 AND expires_at > ?2 RETURNING scopes",
            params![digest(code), now_ts],
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| anyhow::anyhow!("invalid or expired client pairing code"))?;
    let scopes: Vec<String> = serde_json::from_str(&scopes_json)?;
    let id = Uuid::new_v4().to_string();
    let token = Uuid::new_v4().simple().to_string();
    tx.execute(
        "INSERT INTO clients (id, name, token_hash, scopes, revoked, last_seen, created_at)
         VALUES (?1, ?2, ?3, ?4, 0, ?5, ?5)",
        params![id, name, digest(&token), scopes_json, now_ts],
    )?;
    tx.commit()?;
    Ok((
        ClientInfo {
            client_id: id,
            name: name.to_owned(),
            scopes,
            revoked: false,
            last_seen: now_ts,
            created_at: now_ts,
        },
        token,
    ))
}

pub fn client_has_scope(db: &Connection, id: &str, scope: &str) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM clients c, json_each(c.scopes) s
         WHERE c.id=?1 AND c.revoked=0 AND s.value=?2)",
        params![id, scope],
        |row| row.get(0),
    )?)
}

pub fn authenticate_client(db: &Connection, token: &str) -> Result<Option<Principal>> {
    let row: Option<(String, String)> = db
        .query_row(
            "SELECT id, scopes FROM clients WHERE token_hash = ?1 AND revoked = 0",
            [digest(token)],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;
    let Some((id, scopes_json)) = row else {
        return Ok(None);
    };
    let scopes: Vec<String> = serde_json::from_str(&scopes_json)?;
    db.execute(
        "UPDATE clients SET last_seen = ?1 WHERE id = ?2",
        params![now(), id],
    )?;
    Ok(Some(Principal::Client { id, scopes }))
}

pub fn list_clients(db: &Connection) -> Result<Vec<ClientInfo>> {
    let mut stmt = db.prepare(
        "SELECT id, name, scopes, revoked, last_seen, created_at FROM clients ORDER BY rowid DESC",
    )?;
    let mut rows = stmt.query([])?;
    let mut out = Vec::new();
    while let Some(row) = rows.next()? {
        let scopes_json: String = row.get(2)?;
        out.push(ClientInfo {
            client_id: row.get(0)?,
            name: row.get(1)?,
            scopes: serde_json::from_str(&scopes_json)?,
            revoked: row.get::<_, i64>(3)? != 0,
            last_seen: row.get(4)?,
            created_at: row.get(5)?,
        });
    }
    Ok(out)
}

pub fn revoke_client(db: &Connection, id: &str) -> Result<bool> {
    Ok(db.execute(
        "UPDATE clients SET revoked = 1 WHERE id = ?1 AND revoked = 0",
        [id],
    )? == 1)
}

pub fn issue(db: &Connection) -> Result<String> {
    db.execute("DELETE FROM pairing_codes WHERE expires_at <= ?1", [now()])?;
    let code = Uuid::new_v4().simple().to_string();
    db.execute(
        "INSERT INTO pairing_codes (code_hash, expires_at) VALUES (?1, ?2)",
        params![digest(&code), now() + PAIRING_TTL_SECS],
    )?;
    Ok(code)
}

pub fn pair(db: &mut Connection, code: &str, name: &str) -> Result<(String, String)> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let consumed = tx.execute(
        "DELETE FROM pairing_codes WHERE code_hash = ?1 AND expires_at > ?2",
        params![digest(code), now()],
    )?;
    ensure!(consumed == 1, "invalid or expired pairing code");

    let id = Uuid::new_v4().to_string();
    let token = Uuid::new_v4().simple().to_string();
    tx.execute(
        "INSERT INTO devices (id, name, token_hash) VALUES (?1, ?2, ?3)",
        params![id, name, digest(&token)],
    )?;
    tx.commit()?;
    Ok((id, token))
}

pub fn authenticate(db: &Connection, token: &str) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT id FROM devices WHERE token_hash = ?1 AND revoked = 0",
            [digest(token)],
            |row| row.get(0),
        )
        .optional()?)
}

/// Returns true only when an active device was revoked.
pub fn revoke(db: &Connection, id: &str) -> Result<bool> {
    Ok(db.execute(
        "UPDATE devices SET revoked = 1 WHERE id = ?1 AND revoked = 0",
        [id],
    )? == 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_is_single_use_and_revocation_blocks_access() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        init(&db)?;
        let code = issue(&db)?;
        let (id, token) = pair(&mut db, &code, "laptop")?;
        assert!(pair(&mut db, &code, "other").is_err());
        let stored: String = db.query_row(
            "SELECT token_hash FROM devices WHERE id = ?1",
            [&id],
            |row| row.get(0),
        )?;
        assert_ne!(stored, token);
        assert_eq!(stored, digest(&token));
        assert_eq!(authenticate(&db, &stored)?, None);
        assert_eq!(authenticate(&db, &token)?.as_deref(), Some(id.as_str()));
        assert!(revoke(&db, &id)?);
        assert_eq!(authenticate(&db, &token)?, None);
        assert!(!revoke(&db, &id)?);
        assert!(!revoke(&db, "missing")?);
        Ok(())
    }

    #[test]
    fn expired_code_is_rejected() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        init(&db)?;
        let code = issue(&db)?;
        db.execute("UPDATE pairing_codes SET expires_at = ?1", [now()])?;
        assert!(pair(&mut db, &code, "laptop").is_err());
        Ok(())
    }

    #[test]
    fn failed_device_insert_preserves_code() -> Result<()> {
        let mut db = Connection::open_in_memory()?;
        init(&db)?;
        let code = issue(&db)?;
        db.execute_batch(
            "CREATE TEMP TRIGGER reject_insert BEFORE INSERT ON devices
             BEGIN SELECT RAISE(ABORT, 'insert failed'); END;",
        )?;
        assert!(pair(&mut db, &code, "laptop").is_err());
        db.execute_batch("DROP TRIGGER reject_insert;")?;
        pair(&mut db, &code, "laptop")?;
        Ok(())
    }
}
