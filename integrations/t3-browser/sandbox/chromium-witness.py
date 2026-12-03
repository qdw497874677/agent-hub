"""Final inner namespace: prove its own view, then exec Chromium in-place."""
import os
import stat
import sys

outer_mnt, outer_pid, profile, *args = sys.argv[1:]
if os.readlink('/proc/self/ns/mnt') == outer_mnt or os.readlink('/proc/self/ns/pid') == outer_pid:
    sys.exit('namespace unchanged')
for path in ('/control/host.sock', '/bridge/target.sock', '/home'):
    try:
        os.lstat(path)
    except FileNotFoundError:
        pass
    else:
        sys.exit('private outer path visible')
if os.environ.get('HOME') != profile or os.environ.get('TMPDIR') != profile or not os.path.isdir(profile):
    sys.exit('profile mismatch')
if os.path.realpath(profile) != profile or os.stat(profile).st_uid != os.getuid() or os.stat(profile).st_mode & 0o077:
    sys.exit('profile not private')
if os.stat('/tmp').st_dev == os.stat(profile).st_dev:
    sys.exit('profile is not a distinct bind mount')
try:
    os.open('/runtime/chromium-witness.py', os.O_WRONLY)
except OSError as error:
    if error.errno != 30:
        raise
else:
    sys.exit('witness writable')
try:
    os.open('/etc/chromium/policies/managed/agent-hub.json', os.O_WRONLY)
except OSError as error:
    if error.errno != 30:
        raise
else:
    sys.exit('managed policy writable')
for fd in (3, 4):
    if not (stat.S_ISFIFO(os.fstat(fd).st_mode) or stat.S_ISSOCK(os.fstat(fd).st_mode)):
        sys.exit('CDP pipe unavailable')
for fd in (0, 1, 2):
    info = os.fstat(fd)
    if not (stat.S_ISFIFO(info.st_mode) or stat.S_ISSOCK(info.st_mode) or stat.S_ISCHR(info.st_mode)):
        sys.exit('unexpected standard descriptor')
os.closerange(5, 1048576)
os.execv('/usr/bin/chromium', ['/usr/bin/chromium', *args])
