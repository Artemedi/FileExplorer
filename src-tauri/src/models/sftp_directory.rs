use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, Eq, PartialEq, Hash)]
pub struct SftpEntry {
    pub path: String,
    pub size_in_bytes: u64,
    pub last_modified: Option<String>,
    pub is_symlink: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Eq, PartialEq, Hash)]
pub struct SFTPDirectory {
    pub sftp_directory: String,
    pub files: Vec<String>,
    pub directories: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub file_entries: Vec<SftpEntry>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub directory_entries: Vec<SftpEntry>,
}
