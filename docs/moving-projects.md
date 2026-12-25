# Add a project to another machine

![Move selected in the destination picker](moving-projects.png)

From the machine picker, choose **Add to another machine**. Select the destination machine and choose how to bring the project over.

- **Move the whole folder** copies the local checkout, including Git history, local branches, stashes, staged and unstaged changes, untracked files, and ignored files such as `.env`. Only send a folder to a machine you trust with its secrets.
- **Clone from Git** uses the remote repository and the existing ignored-file selection. This option requires a Git remote.

Browse to a parent folder or enter the full destination path. Check the final path before starting. Move accepts a new folder or an empty directory. It never merges two checkouts.

For Move, review the file count, size, and list of ignored build directories. Check a directory to include it. Stop agents and build processes that are changing the checkout. If the source changes during transfer, retry after it settles.

The app relays bounded chunks between the machines. Keep the app open and both machines connected. The destination checks disk space, writes to a private staging directory, rereads the files to verify their SHA-256 checksum, and renames the directory into place. You can cancel until publication starts.

## Keeping the original

The original stays by default. If you select removal, KingsCode asks again after the destination has verified and registered the copy. Removal sends the **entire original folder**, including any skipped build directories, to the system Trash or Recycle Bin. If Trash is unavailable, the original stays in place. Project settings and chat history remain on their respective machines.

## Compatibility

Both machines need a version of KingsCode that supports Move. The source needs filesystem read access, the destination needs write access and permission to add projects, and removal also needs source write access.

Use a standalone checkout. Linked worktrees, separate Git directories, and repositories that share Git objects may depend on paths outside the folder. Move refuses these layouts. It also rejects external or absolute symlink targets, unsupported filenames, sockets, devices, and pipes.

Unix transfers preserve owner, group, and other permission bits. Windows uses its native read-only attribute and may require Developer Mode or permission to create symbolic links. When moving from Windows to Unix, KingsCode uses owner-only permissions and recovers the executable bit for tracked scripts from the Git index. Check executable permissions on untracked scripts.
