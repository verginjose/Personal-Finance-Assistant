//! Minimal transactional Brevo transport. The only destinations are the
//! public API (Compose) and Varavu's fixed-target, mTLS-protected egress proxy.
use reqwest::{Client, header::HeaderValue};
use serde_json::json;
use std::time::Duration;

const DIRECT: &str = "https://api.brevo.com/v3/smtp/email";
const PROXY: &str = "http://brevo-egress.pfa.svc.cluster.local:8080/v3/smtp/email";

#[derive(Clone)]
pub(crate) struct Mailer {
    client: Client,
    key: HeaderValue,
    sender: String,
    endpoint: String,
}

impl Mailer {
    pub(crate) fn from_env() -> Option<Self> {
        let key = std::env::var("BREVO_API_KEY").unwrap_or_default();
        let sender = std::env::var("BREVO_SENDER_EMAIL").unwrap_or_default();
        if key.is_empty() || sender.is_empty() {
            return None;
        }
        let endpoint = match std::env::var("BREVO_TRANSPORT").as_deref() {
            Ok("proxy") => PROXY,
            Ok("direct") | Err(_) => DIRECT,
            _ => return None,
        };
        Self::new(&key, sender, endpoint.into())
    }

    fn new(key: &str, sender: String, endpoint: String) -> Option<Self> {
        let mut key = HeaderValue::from_str(key).ok()?;
        key.set_sensitive(true);
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(3))
            .timeout(Duration::from_secs(8))
            .build()
            .ok()?;
        Some(Self {
            client,
            key,
            sender,
            endpoint,
        })
    }

    /// Never log the response body, the API key, recipient or OTP. No automatic
    /// retries: a timed-out send may already have been accepted by Brevo.
    pub(crate) async fn send(&self, to: &str, subject: &str, text: &str) -> bool {
        match self
            .client
            .post(&self.endpoint)
            .header("api-key", self.key.clone())
            .json(&json!({
                "sender": {"email": self.sender, "name": "Varavu"},
                "to": [{"email": to}],
                "subject": subject,
                "textContent": text,
            }))
            .send()
            .await
        {
            Ok(response) => response.status().is_success(),
            Err(_) => false,
        }
    }

    #[cfg(test)]
    pub(crate) fn for_test(endpoint: String) -> Self {
        Self::new("test-key", "sender@example.test".into(), endpoint).unwrap()
    }
}
