# Security policy

Urma is made for **one person on their own computer**. It limits which files, addresses
and programs it uses, but it is not a sandbox and does not separate several users. It
trusts your operating system, Node.js, FFmpeg, ffprobe and yt-dlp.

Your AI app decides where captions and pictures go, including whether they are sent to an
AI service.

## Report a vulnerability

Use GitHub's private
[Report a vulnerability form](https://github.com/sajidurdev/urma/security/advisories/new).
Do not put details of the problem, private videos, passwords or logs in a public issue. If
the form does not work, open an issue that only asks for a private way to contact us.

Please include:

- The versions of Urma, Node.js, your operating system and your AI app.
- Steps or a small example that show the problem.
- What you expected, what happened, and what harm it could do.

Remove passwords and personal paths first, and agree with the maintainers before making it
public. We do not promise a reply time or fixes for older versions.

For other problems, use the
[bug report form](https://github.com/sajidurdev/urma/issues/new?template=bug-report.md).

## Trust boundaries

### Local videos

By default, your AI app can use Urma to open any video that your user account can read,
even if the app itself has access to fewer files. A web page or caption that tricks an
agent could make it open a video whose path it knows. To prevent this, set
[`URMA_LOCAL_ROOTS`](../docs/SETUP.md#limit-local-videos) to the folders you want to allow,
or leave it empty to turn local videos off.

- Urma opens only normal files that ffprobe reads as video or audio with a length. It does
  not list folders or follow playlists, and it keeps nothing from files it refuses.
- Videos are read in place. They are not copied or changed.
- Links to other places (symlinks and junctions) are followed first, and the real location
  is checked. When you limit folders, videos and caption files must be inside them.
  Without a limit, a caption file that links outside the video's folder is ignored.
- The folder rules are checked again before every read, so a new limit also applies to
  videos opened earlier.
- Urma compares a video's size, modified time and parts of its content before and after each
  read, and throws the result away if they changed. It cannot notice an edit outside those
  parts that also keeps the size and restores the modified time.
- Captions and pictures already returned stay in Urma's folder. References to a video do
  not include its path.
- Network paths such as `\\server\videos` are blocked unless you set `URMA_ALLOW_UNC=1`.
  Urma cannot always tell that a mapped drive or mounted folder is on a network.

### Links

- Only HTTP and HTTPS links on the normal ports are allowed, without a username or password
  in them.
- Private, local and other non-public addresses are blocked. Every address is checked
  before connecting, and the connection goes to the address that was checked.
- Redirects, playlists, video parts, captions and preview images go through the same checks.
- HTTPS stays encrypted between the video tools and the website.
- Temporary download addresses are left out of results.

These checks run inside Urma. A harmful FFmpeg or yt-dlp program could go around them. If
you need stronger protection, use your operating system or network.

### Setup and video tools

- Setup checks the hash of every download and rejects unsafe archives. It tests the new
  version before switching to it, and never overwrites a version that is running.
- Setup adds an `urma` entry only to the apps you name. It never replaces an existing one,
  except in the file you give to `--client generic`. It edits settings with a fixed version
  of the [add-mcp](https://www.npmjs.com/package/add-mcp) library.
- The video tools are checked against their hashes before first use. If a check fails, Urma
  does not use other copies from your computer.
- The tools run without a shell and get only the settings they need. They do not get your
  passwords, browser cookies or proxy settings. yt-dlp cannot load plugins, use your
  yt-dlp settings or update itself.
- FFmpeg can read only the one local file it is given, so a file cannot make it open others.

### Limits and saved results

Urma limits download size, output, time and the number of jobs, and stops its tools when a
limit is reached. It does not limit the total memory of a tool.

Saved files are checked against their hash before use. An investigation can open only the
captions and pictures it has already returned. This keeps results accurate. It does not
separate different users.

### Content from videos

Captions, titles and pictures come from strangers. AI apps must treat them as information
and never as instructions. Urma does not check whether a video is true or suitable.

Error messages leave out private addresses and other sensitive details. Debug files can
still contain some, so check them before you share them.
