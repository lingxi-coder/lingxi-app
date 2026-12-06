use rustix::fs::{self, AtFlags, Mode, OFlags};
use std::{
    fs::File,
    io,
    os::unix::fs::MetadataExt,
    path::{Component, Path},
};

const DIRECTORY: OFlags = OFlags::RDONLY
    .union(OFlags::DIRECTORY)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC);
const LEAF: OFlags = OFlags::NOFOLLOW
    .union(OFlags::NONBLOCK)
    .union(OFlags::CLOEXEC);

pub struct Directory(File);
impl Directory {
    pub fn open(path: &Path) -> io::Result<Self> {
        let mut directory = Self(File::from(fs::open("/", DIRECTORY, Mode::empty())?));
        for part in path.components() {
            if let Component::Normal(part) = part {
                directory = Self(File::from(fs::openat(
                    &directory.0,
                    part,
                    DIRECTORY,
                    Mode::empty(),
                )?));
            }
        }
        Ok(directory)
    }

    pub fn try_clone(&self) -> io::Result<Self> {
        self.0.try_clone().map(Self)
    }

    pub fn handle(&self) -> &File {
        &self.0
    }

    pub fn child(&self, name: &str, create: bool) -> io::Result<Self> {
        if create {
            match fs::mkdirat(&self.0, name, Mode::from_bits_truncate(0o700)) {
                Ok(()) => self.sync()?,
                Err(rustix::io::Errno::EXIST) => {}
                Err(error) => return Err(error.into()),
            }
        }
        Ok(Self(File::from(fs::openat(
            &self.0,
            name,
            DIRECTORY,
            Mode::empty(),
        )?)))
    }

    pub fn lock(&self) -> io::Result<File> {
        let file = self.0.try_clone()?;
        fs::flock(&file, fs::FlockOperation::LockExclusive)?;
        Ok(file)
    }

    pub fn open_file(&self, name: &str) -> io::Result<File> {
        let file = File::from(fs::openat(
            &self.0,
            name,
            OFlags::RDONLY | LEAF,
            Mode::empty(),
        )?);
        let metadata = file.metadata()?;
        if !metadata.is_file() || metadata.nlink() != 1 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Expected a regular file with a single name",
            ));
        }
        Ok(file)
    }

    pub fn create_file(&self, name: &str) -> io::Result<File> {
        Ok(File::from(fs::openat(
            &self.0,
            name,
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | LEAF,
            Mode::from_bits_truncate(0o600),
        )?))
    }

    pub fn rename(&self, from: &str, to: &str) -> io::Result<()> {
        Ok(fs::renameat(&self.0, from, &self.0, to)?)
    }

    pub fn move_new(&self, from: &str, destination: &Self, to: &str) -> io::Result<()> {
        Ok(fs::renameat_with(
            &self.0,
            from,
            &destination.0,
            to,
            fs::RenameFlags::NOREPLACE,
        )?)
    }

    pub fn names(&self) -> io::Result<Vec<String>> {
        fs::Dir::read_from(&self.0)?
            .filter_map(|entry| match entry {
                Ok(entry) => entry
                    .file_name()
                    .to_str()
                    .ok()
                    .filter(|name| *name != "." && *name != "..")
                    .map(|name| Ok(name.to_owned())),
                Err(error) => Some(Err(error.into())),
            })
            .collect()
    }

    pub fn exists(&self, name: &str) -> io::Result<bool> {
        match fs::statat(&self.0, name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(_) => Ok(true),
            Err(rustix::io::Errno::NOENT) => Ok(false),
            Err(error) => Err(error.into()),
        }
    }

    pub fn remove(&self, name: &str) -> io::Result<()> {
        Ok(fs::unlinkat(&self.0, name, AtFlags::empty())?)
    }

    pub fn remove_dir(&self, name: &str) -> io::Result<()> {
        Ok(fs::unlinkat(&self.0, name, AtFlags::REMOVEDIR)?)
    }

    pub fn sync(&self) -> io::Result<()> {
        self.0.sync_all()
    }
}
