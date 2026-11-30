//! Who may connect: the HMI's users (`<data>/users.toml`). Viewers browse,
//! read and subscribe; operators and above also write. Anonymous clients only
//! when `[opcua] anonymous = true`, and never write. User names and passwords
//! are only accepted on signed and encrypted endpoints.

use async_trait::async_trait;
use moviclone_auth::{Auth, AuthError, Role};
use opcua::crypto::SecurityPolicy;
use opcua::server::address_space::AccessLevel;
use opcua::server::authenticator::{user_pass_security_policy_id, AuthManager, CoreServerPermissions, Password, UserToken};
use opcua::server::ServerEndpoint;
use opcua::types::{Error, NodeId, StatusCode, UAString, UserTokenPolicy, UserTokenType};
use std::sync::Arc;

/// Policy id the server expects for anonymous tokens.
const ANONYMOUS_POLICY: &str = "anonymous";

pub struct Users {
    pub auth: Arc<Auth>,
    pub anonymous: bool,
}

impl Users {
    fn role(&self, token: &UserToken) -> Option<Role> {
        if token.is_anonymous() {
            return self.anonymous.then_some(Role::Viewer);
        }
        self.auth.role_of(&token.0)
    }
}

fn encrypted(endpoint: &ServerEndpoint) -> bool {
    endpoint.security_policy() != SecurityPolicy::None
}

#[async_trait]
impl AuthManager for Users {
    async fn authenticate_anonymous_token(&self, _endpoint: &ServerEndpoint) -> Result<(), Error> {
        if self.anonymous {
            Ok(())
        } else {
            Err(Error::new(StatusCode::BadIdentityTokenRejected, "sign in with a user name and password"))
        }
    }

    async fn authenticate_username_identity_token(
        &self,
        endpoint: &ServerEndpoint,
        username: &str,
        password: &Password,
    ) -> Result<UserToken, Error> {
        if !encrypted(endpoint) {
            return Err(Error::new(StatusCode::BadIdentityTokenRejected, "passwords are only accepted on encrypted endpoints"));
        }
        let (auth, name, pw) = (self.auth.clone(), username.to_string(), password.get().to_string());
        match tokio::task::spawn_blocking(move || auth.verify(&name, &pw)).await {
            Ok(Ok(user)) => {
                tracing::info!(user = %user.name, role = %user.role, "OPC UA sign-in");
                Ok(UserToken(user.name))
            }
            Ok(Err(AuthError::TooMany(m))) => Err(Error::new(StatusCode::BadUserAccessDenied, m)),
            Ok(Err(AuthError::Internal(m))) => Err(Error::new(StatusCode::BadInternalError, m)),
            Ok(Err(_)) => Err(Error::new(StatusCode::BadUserAccessDenied, "wrong user name or password")),
            Err(e) => Err(Error::new(StatusCode::BadInternalError, e.to_string())),
        }
    }

    fn effective_user_access_level(&self, token: &UserToken, level: AccessLevel, _node: &NodeId) -> AccessLevel {
        match self.role(token) {
            Some(r) if r >= Role::Operator => level,
            Some(_) => level & !AccessLevel::CURRENT_WRITE,
            // A user removed since signing in.
            None => AccessLevel::empty(),
        }
    }

    fn user_token_policies(&self, endpoint: &ServerEndpoint) -> Vec<UserTokenPolicy> {
        let mut out = Vec::new();
        if self.anonymous {
            out.push(UserTokenPolicy {
                policy_id: UAString::from(ANONYMOUS_POLICY),
                token_type: UserTokenType::Anonymous,
                issued_token_type: UAString::null(),
                issuer_endpoint_url: UAString::null(),
                security_policy_uri: UAString::null(),
            });
        }
        if encrypted(endpoint) {
            out.push(UserTokenPolicy {
                policy_id: user_pass_security_policy_id(endpoint),
                token_type: UserTokenType::UserName,
                issued_token_type: UAString::null(),
                issuer_endpoint_url: UAString::null(),
                security_policy_uri: UAString::null(),
            });
        }
        out
    }

    fn core_permissions(&self, token: &UserToken) -> CoreServerPermissions {
        CoreServerPermissions { read_diagnostics: self.role(token).is_some_and(|r| r >= Role::Engineer) }
    }
}
