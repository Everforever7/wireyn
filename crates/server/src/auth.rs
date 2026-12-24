use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use sha2::{Digest, Sha256};
use uuid::Uuid;
use wireyn_protocol::now;

const PAIRING_TTL_SECS: i64 = 300;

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
        );",
    )?;
    Ok(())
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
