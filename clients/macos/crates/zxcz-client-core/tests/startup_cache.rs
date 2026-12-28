use std::fs;
use zxcz_client_core::ZxczClientCore;

#[test]
fn failed_cache_open_preserves_existing_data() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("cache.sqlite");
    let bytes = b"test-only invalid database fixture";
    fs::write(&path, bytes).unwrap();

    assert!(ZxczClientCore::new(path.to_string_lossy().into_owned()).is_err());
    assert_eq!(fs::read(&path).unwrap(), bytes);
}

#[test]
fn cache_unavailable_can_be_retried_after_the_directory_is_available() {
    let directory = tempfile::tempdir().unwrap();
    let support = directory.path().join("support");
    let path = support.join("cache.sqlite");
    fs::write(&support, b"not a directory").unwrap();
    assert!(ZxczClientCore::new(path.to_string_lossy().into_owned()).is_err());
    assert_eq!(fs::read(&support).unwrap(), b"not a directory");

    fs::remove_file(&support).unwrap();
    fs::create_dir(&support).unwrap();
    let core = ZxczClientCore::new(path.to_string_lossy().into_owned()).unwrap();
    assert!(core.list_profiles().unwrap().is_empty());
}
