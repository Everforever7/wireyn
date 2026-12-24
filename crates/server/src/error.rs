use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Serialize;
use serde_json::{Value, json};

#[derive(Debug)]
pub enum ApiError {
    BadRequest(&'static str, String),
    Unauthorized(String),
    Forbidden(String),
    NotFound(String),
    Conflict(&'static str, String),
    Unprocessable {
        code: &'static str,
        message: String,
        details: Option<Value>,
    },
    ServiceUnavailable(&'static str, String),
    GatewayTimeout(&'static str, String),
    Internal(anyhow::Error),
}

#[derive(Serialize)]
struct ErrorBody<'a> {
    error: ErrorDetail<'a>,
}

#[derive(Serialize)]
struct ErrorDetail<'a> {
    code: &'a str,
    message: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    details: &'a Option<Value>,
}

impl ApiError {
    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::BadRequest("bad_request", message.into())
    }

    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self::Unauthorized(message.into())
    }

    pub fn forbidden(message: impl Into<String>) -> Self {
        Self::Forbidden(message.into())
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::NotFound(message.into())
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self::Conflict("conflict", message.into())
    }

    pub fn conflict_code(code: &'static str, message: impl Into<String>) -> Self {
        Self::Conflict(code, message.into())
    }

    pub fn gateway_timeout(code: &'static str, message: impl Into<String>) -> Self {
        Self::GatewayTimeout(code, message.into())
    }

    pub fn model_unavailable(requested: &str, available: Vec<String>) -> Self {
        Self::Unprocessable {
            code: "model_unavailable",
            message: format!("model '{requested}' is not available"),
            details: Some(json!({
                "requested": requested,
                "available": available,
            })),
        }
    }

    pub fn service_unavailable(code: &'static str, message: impl Into<String>) -> Self {
        Self::ServiceUnavailable(code, message.into())
    }

    pub fn internal(err: impl Into<anyhow::Error>) -> Self {
        Self::Internal(err.into())
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, code, message, details) = match self {
            Self::BadRequest(code, msg) => (StatusCode::BAD_REQUEST, code, msg, None),
            Self::Unauthorized(msg) => (StatusCode::UNAUTHORIZED, "unauthorized", msg, None),
            Self::Forbidden(msg) => (StatusCode::FORBIDDEN, "forbidden", msg, None),
            Self::NotFound(msg) => (StatusCode::NOT_FOUND, "not_found", msg, None),
            Self::Conflict(code, msg) => (StatusCode::CONFLICT, code, msg, None),
            Self::Unprocessable {
                code,
                message,
                details,
            } => (StatusCode::UNPROCESSABLE_ENTITY, code, message, details),
            Self::ServiceUnavailable(code, msg) => {
                (StatusCode::SERVICE_UNAVAILABLE, code, msg, None)
            }
            Self::GatewayTimeout(code, msg) => (StatusCode::GATEWAY_TIMEOUT, code, msg, None),
            Self::Internal(err) => {
                eprintln!("server internal error: {err:#}");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal_error",
                    "internal server error".to_owned(),
                    None,
                )
            }
        };
        (
            status,
            Json(ErrorBody {
                error: ErrorDetail {
                    code,
                    message: &message,
                    details: &details,
                },
            }),
        )
            .into_response()
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::BadRequest(code, msg) => write!(f, "{code}: {msg}"),
            Self::Unauthorized(msg) => write!(f, "unauthorized: {msg}"),
            Self::Forbidden(msg) => write!(f, "forbidden: {msg}"),
            Self::NotFound(msg) => write!(f, "not_found: {msg}"),
            Self::Conflict(code, msg) => write!(f, "{code}: {msg}"),
            Self::Unprocessable { code, message, .. } => write!(f, "{code}: {message}"),
            Self::ServiceUnavailable(code, msg) => write!(f, "{code}: {msg}"),
            Self::GatewayTimeout(code, msg) => write!(f, "{code}: {msg}"),
            Self::Internal(err) => write!(f, "internal_error: {err}"),
        }
    }
}

impl std::error::Error for ApiError {}

impl From<rusqlite::Error> for ApiError {
    fn from(err: rusqlite::Error) -> Self {
        match err {
            rusqlite::Error::QueryReturnedNoRows => Self::not_found("resource not found"),
            other => Self::Internal(other.into()),
        }
    }
}

impl From<anyhow::Error> for ApiError {
    fn from(err: anyhow::Error) -> Self {
        if let Some(api) = err.downcast_ref::<rusqlite::Error>() {
            return match api {
                rusqlite::Error::QueryReturnedNoRows => Self::not_found("resource not found"),
                _ => Self::Internal(err),
            };
        }
        Self::conflict(err.to_string())
    }
}

pub type ApiResult<T> = Result<Json<T>, ApiError>;
