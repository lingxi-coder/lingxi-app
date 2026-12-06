use std::{
    fs::{self, File, OpenOptions},
    io,
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
    },
    path::{Component, Path, PathBuf},
    sync::Arc,
};

const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const BACKUP_SEMANTICS: u32 = 0x0200_0000;
const REPARSE_POINT: u32 = 0x400;
const SHARE_READ_WRITE: u32 = 3;

pub struct Directory {
    path: PathBuf,
    // Omitting FILE_SHARE_DELETE pins each checked directory name during all
    // operations below it. A reparse point is opened itself and then refused.
    pins: Vec<Arc<File>>,
}
impl Directory {
    pub fn open(path: &Path) -> io::Result<Self> {
        let mut directory = Self {
            path: PathBuf::new(),
            pins: Vec::new(),
        };
        for part in path.components() {
            directory.path.push(part.as_os_str());
            if matches!(part, Component::RootDir | Component::Normal(_)) {
                directory.pin()?;
            }
        }
        Ok(directory)
    }

    fn pin(&mut self) -> io::Result<()> {
        let file = OpenOptions::new()
            .read(true)
            .share_mode(SHARE_READ_WRITE)
            .custom_flags(OPEN_REPARSE_POINT | BACKUP_SEMANTICS)
            .open(&self.path)?;
        let info = file.metadata()?;
        if !info.is_dir() || info.file_attributes() & REPARSE_POINT != 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Unsafe Bot directory",
            ));
        }
        self.pins.push(Arc::new(file));
        Ok(())
    }

    pub fn try_clone(&self) -> io::Result<Self> {
        Ok(Self {
            path: self.path.clone(),
            pins: self.pins.clone(),
        })
    }

    pub fn handle(&self) -> &File {
        self.pins
            .last()
            .expect("an open directory is pinned")
            .as_ref()
    }

    pub fn child(&self, name: &str, create: bool) -> io::Result<Self> {
        let mut child = Self {
            path: self.path.join(name),
            pins: self.pins.clone(),
        };
        if create {
            match fs::create_dir(&child.path) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error),
            }
        }
        child.pin()?;
        Ok(child)
    }

    pub fn lock(&self) -> io::Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .share_mode(SHARE_READ_WRITE)
            .custom_flags(OPEN_REPARSE_POINT)
            .open(self.path.join(".market-upgrade.lock"))?;
        if file.metadata()?.file_attributes() & REPARSE_POINT != 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Unsafe Bot lock file",
            ));
        }
        file.lock()?;
        Ok(file)
    }

    pub fn open_file(&self, name: &str) -> io::Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(OPEN_REPARSE_POINT)
            .open(self.path.join(name))?;
        let info = file.metadata()?;
        if !info.is_file() || info.file_attributes() & REPARSE_POINT != 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Unsafe Bot file",
            ));
        }
        Ok(file)
    }

    pub fn create_file(&self, name: &str) -> io::Result<File> {
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(self.path.join(name))
    }

    pub fn rename(&self, from: &str, to: &str) -> io::Result<()> {
        fs::rename(self.path.join(from), self.path.join(to))
    }

    pub fn move_new(&self, from: &str, destination: &Self, to: &str) -> io::Result<()> {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn MoveFileExW(from: *const u16, to: *const u16, flags: u32) -> i32;
        }
        let wide =
            |path: PathBuf| -> Vec<u16> { path.as_os_str().encode_wide().chain([0]).collect() };
        let from = wide(self.path.join(from));
        let to = wide(destination.path.join(to));
        // Both pinned directories and both NUL-terminated names live through the call. No replace flag.
        if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn names(&self) -> io::Result<Vec<String>> {
        fs::read_dir(&self.path)?
            .filter_map(|entry| match entry {
                Ok(entry) => entry.file_name().into_string().ok().map(Ok),
                Err(error) => Some(Err(error)),
            })
            .collect()
    }

    pub fn exists(&self, name: &str) -> io::Result<bool> {
        match fs::symlink_metadata(self.path.join(name)) {
            Ok(_) => Ok(true),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        }
    }

    pub fn remove(&self, name: &str) -> io::Result<()> {
        fs::remove_file(self.path.join(name))
    }

    pub fn remove_dir(&self, name: &str) -> io::Result<()> {
        let path = self.path.join(name);
        let info = fs::symlink_metadata(&path)?;
        if !info.is_dir() || info.file_attributes() & REPARSE_POINT != 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Unsafe Bot directory",
            ));
        }
        fs::remove_dir(path)
    }

    pub fn sync(&self) -> io::Result<()> {
        Ok(())
    }
}
