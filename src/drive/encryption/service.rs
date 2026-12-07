use crate::drive::encryption::{
    model::{FileKeyRef, NewFileKeyRef},
    repository::EncryptionRepository,
};
use crate::drive::permissions::service::PermissionsService;
use crate::drive::sharing::model::file_key_subject;
use crate::shared::ApiError;
use std::sync::Arc;
use uuid::Uuid;

pub struct EncryptionService {
    repo: Arc<EncryptionRepository>,
    permissions: Arc<PermissionsService>,
}

impl EncryptionService {
    pub fn new(repo: Arc<EncryptionRepository>, permissions: Arc<PermissionsService>) -> Self {
        EncryptionService { repo, permissions }
    }

    /// Store or update the caller's encrypted file key.
    /// The caller must have at least viewer-level access to the file.
    pub fn set_file_key(
        &self,
        caller_id: &str,
        file_id: &str,
        encrypted_file_key: &str,
        key_version: i32,
    ) -> Result<FileKeyRef, ApiError> {
        // Caller must have access to the file.
        self.permissions
            .get_effective_role(caller_id, "file", file_id)?
            .ok_or_else(|| ApiError::new(403, "FORBIDDEN", "Access denied"))?;

        // A link guest's session stores and reads its link's key, never one of its own (#321).
        let subject = file_key_subject(caller_id);
        let id = Uuid::new_v4().to_string();
        self.repo.upsert_file_key(NewFileKeyRef {
            id: &id,
            file_id,
            user_id: &subject,
            encrypted_file_key,
            key_version,
        })
    }

    /// `set_file_key`, filed under `subject` rather than the caller's own subject: a personal
    /// access token acting as `caller_id` stores the copy sealed to its agent key (#361).
    pub fn set_file_key_for(
        &self,
        caller_id: &str,
        file_id: &str,
        subject: &str,
        encrypted_file_key: &str,
        key_version: i32,
    ) -> Result<FileKeyRef, ApiError> {
        self.permissions
            .get_effective_role(caller_id, "file", file_id)?
            .ok_or_else(|| ApiError::new(403, "FORBIDDEN", "Access denied"))?;
        let id = Uuid::new_v4().to_string();
        self.repo.upsert_file_key(NewFileKeyRef {
            id: &id,
            file_id,
            user_id: subject,
            encrypted_file_key,
            key_version,
        })
    }

    /// `get_file_key`, for the copy filed under `subject`.
    pub fn get_file_key_for(
        &self,
        caller_id: &str,
        file_id: &str,
        subject: &str,
    ) -> Result<Option<FileKeyRef>, ApiError> {
        self.permissions
            .get_effective_role(caller_id, "file", file_id)?
            .ok_or_else(|| ApiError::new(403, "FORBIDDEN", "Access denied"))?;
        self.repo.get_file_key(file_id, subject)
    }

    /// Retrieve the caller's encrypted file key.
    pub fn get_file_key(
        &self,
        caller_id: &str,
        file_id: &str,
    ) -> Result<Option<FileKeyRef>, ApiError> {
        // Caller must have access to the file.
        self.permissions
            .get_effective_role(caller_id, "file", file_id)?
            .ok_or_else(|| ApiError::new(403, "FORBIDDEN", "Access denied"))?;

        self.repo.get_file_key(file_id, &file_key_subject(caller_id))
    }

    /// Share a file key with another user.
    /// `caller` must be owner or editor; the `encrypted_file_key` is the DEK
    /// already re-sealed by the client with `recipient_id`'s public key, and
    /// `key_version` says which version of *the recipient's* keyring that was —
    /// not the caller's.
    pub fn share_file_key(
        &self,
        caller_id: &str,
        file_id: &str,
        recipient_id: &str,
        encrypted_file_key: &str,
        key_version: i32,
    ) -> Result<FileKeyRef, ApiError> {
        let role = self
            .permissions
            .get_effective_role(caller_id, "file", file_id)?
            .ok_or_else(|| ApiError::new(403, "FORBIDDEN", "Access denied"))?;

        if role != "owner" && role != "editor" {
            return Err(ApiError::new(
                403,
                "FORBIDDEN",
                "Only owners and editors can share file keys",
            ));
        }

        // The recipient must also have been granted permission to the file.
        self.permissions
            .get_effective_role(recipient_id, "file", file_id)?
            .ok_or_else(|| {
                ApiError::new(
                    400,
                    "RECIPIENT_NO_ACCESS",
                    "Recipient does not have access to this file",
                )
            })?;

        let id = Uuid::new_v4().to_string();
        self.repo.upsert_file_key(NewFileKeyRef {
            id: &id,
            file_id,
            user_id: recipient_id,
            encrypted_file_key,
            key_version,
        })
    }

    /// Delete the key ref for a user (called when permission is revoked).
    pub fn delete_file_key(&self, file_id: &str, user_id: &str) -> Result<(), ApiError> {
        self.repo.delete_file_key(file_id, user_id)
    }
}
