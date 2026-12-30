//! Shared MinIO/RabbitMQ clients, private-bucket initialization and readiness.

use super::object_store::digest;
use crate::{Error, Result, env, required};
use axum::http::StatusCode;
use lapin::{Channel, Connection};
use std::time::Duration;
use tokio::sync::Semaphore;

pub(crate) struct Storage {
    pub(super) client: reqwest::Client,
    pub(super) endpoint: String,
    r2: bool,
    pub(super) access: String,
    pub(super) secret: String,
    pub(super) receipts: String,
    pub(super) profiles: String,
    pub(super) rabbit: Option<tokio::sync::Mutex<(Connection, Channel)>>,
    pub(super) ocr_modal_wake_url: Option<String>,
    pub(super) internal_token: String,
    pub(super) uploads: std::sync::Arc<Semaphore>,
}

fn r2_endpoint(endpoint: &str) -> bool {
    let Ok(url) = url::Url::parse(endpoint) else {
        return false;
    };
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none()
        && url
            .host_str()
            .is_some_and(|host| host.ends_with(".r2.cloudflarestorage.com"))
}

impl Storage {
    pub async fn new() -> Result<Self> {
        let rabbit_url_configured = !env("RABBITMQ_URL", "").trim().is_empty();
        let rabbit = if env("OCR_ENABLED", "true") == "false" && !rabbit_url_configured {
            None
        } else {
            Some(tokio::sync::Mutex::new(Self::connect_rabbit().await?))
        };
        let ocr_modal_wake_url = {
            let raw = env("OCR_MODAL_WAKE_URL", "");
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        };
        let endpoint = env("MINIO_ENDPOINT", "http://minio:9000");
        let r2 = match env("OBJECT_STORAGE", "minio").as_str() {
            "minio" => false,
            "r2" if r2_endpoint(&endpoint) => true,
            _ => {
                return Err(Error::internal(
                    "Invalid object storage backend or endpoint",
                ));
            }
        };
        let storage = Self {
            endpoint,
            r2,
            client: reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(5))
                .timeout(Duration::from_secs(120))
                .build()
                .map_err(Error::internal)?,
            access: required("MINIO_ACCESS_KEY"),
            secret: std::env::var("MINIO_SECRET_KEY")
                .unwrap_or_else(|_| required("MINIO_ROOT_PASSWORD")),
            receipts: env("MINIO_BUCKET", "receipts"),
            profiles: env("MINIO_PROFILE_BUCKET", "profiles"),
            rabbit,
            ocr_modal_wake_url,
            internal_token: env("INTERNAL_API_TOKEN", ""),
            uploads: std::sync::Arc::new(Semaphore::new(2)),
        };
        // R2 uses pre-created buckets. Public access is managed by Cloudflare.
        if storage.r2 {
            storage.check_r2_buckets().await?;
            return Ok(storage);
        }
        for bucket in [&storage.receipts, &storage.profiles] {
            let response = storage
                .request(reqwest::Method::HEAD, bucket, "", false, &digest(b""), None)
                .await?;
            if response.status() == StatusCode::NOT_FOUND {
                let response = storage
                    .request(reqwest::Method::PUT, bucket, "", false, &digest(b""), None)
                    .await?;
                if !response.status().is_success() && response.status() != StatusCode::CONFLICT {
                    return Err(Error::internal(format!(
                        "bucket creation returned {}",
                        response.status()
                    )));
                }
            } else if !response.status().is_success() {
                return Err(Error::internal(format!(
                    "bucket lookup returned {}",
                    response.status()
                )));
            }
            // Remove legacy public-read policies before opening the HTTP listener.
            let response = storage
                .request(
                    reqwest::Method::DELETE,
                    bucket,
                    "",
                    true,
                    &digest(b""),
                    None,
                )
                .await?;
            if !response.status().is_success() && response.status() != StatusCode::NOT_FOUND {
                return Err(Error::internal("Could not make bucket private"));
            }
        }
        Ok(storage)
    }
    async fn check_r2_buckets(&self) -> Result<()> {
        for bucket in [&self.receipts, &self.profiles] {
            let response = self
                .request(reqwest::Method::HEAD, bucket, "", false, &digest(b""), None)
                .await?;
            if !response.status().is_success() {
                return Err(Error::internal(format!(
                    "R2 bucket lookup returned {}",
                    response.status()
                )));
            }
        }
        Ok(())
    }

    pub async fn ready(&self) -> Result<()> {
        if self.r2 {
            self.check_r2_buckets().await?;
        } else {
            let response = self
                .client
                .get(format!("{}/minio/health/ready", self.endpoint))
                .send()
                .await
                .map_err(Error::internal)?;
            if !response.status().is_success() {
                return Err(Error::internal("MinIO unavailable"));
            }
        }
        if self.rabbit.is_some() {
            self.rabbit_channel().await?;
        }
        Ok(())
    }
}

#[test]
fn accepts_only_https_r2_api_origins() {
    assert!(r2_endpoint("https://account.r2.cloudflarestorage.com"));
    for url in [
        "http://account.r2.cloudflarestorage.com",
        "https://account.r2.cloudflarestorage.com.example.org",
        "https://minio:9000",
        "https://account.r2.cloudflarestorage.com/bucket",
    ] {
        assert!(!r2_endpoint(url));
    }
}
