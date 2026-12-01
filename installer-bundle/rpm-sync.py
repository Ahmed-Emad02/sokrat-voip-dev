#!/usr/libexec/platform-python
"""Pick the bundled RPMs a host actually needs.

Prints, one per line, the path of every bundled package that is missing from
the host or newer than the installed copy. Packages already installed at the
same or a newer version are left alone: reinstalling them only costs time, and
installing an older copy would downgrade a host that has been updated.

Kernel-style install-only packages are only installed when no copy exists, so
the bundle never replaces the running kernel's modules or headers.

Usage: rpm-sync.py [--only name[,name...]] DIR [DIR...]
Runs on the platform python that dnf itself uses, so it needs nothing that a
minimal Rocky/RHEL 8 lacks.
"""

import os
import sys

import rpm

INSTALL_ONLY = ('kernel', 'kernel-core', 'kernel-modules', 'kernel-modules-extra', 'kernel-devel')


def evr(header):
    epoch = header[rpm.RPMTAG_EPOCH]
    return (str(epoch) if epoch is not None else '0', header[rpm.RPMTAG_VERSION], header[rpm.RPMTAG_RELEASE])


def text(value):
    return value.decode() if isinstance(value, bytes) else value


def bundled(dirs, ts):
    """name.arch -> (evr, path) of the newest bundled copy."""
    best = {}
    for directory in dirs:
        if not os.path.isdir(directory):
            continue
        for entry in sorted(os.listdir(directory)):
            if not entry.endswith('.rpm') or entry.endswith('.src.rpm'):
                continue
            path = os.path.join(directory, entry)
            try:
                with open(path, 'rb') as handle:
                    header = ts.hdrFromFdno(handle.fileno())
            except (rpm.error, OSError) as error:
                sys.stderr.write('rpm-sync: unreadable package %s: %s\n' % (path, error))
                continue
            key = (text(header[rpm.RPMTAG_NAME]), text(header[rpm.RPMTAG_ARCH]))
            version = tuple(text(part) for part in evr(header))
            if key not in best or rpm.labelCompare(version, best[key][0]) > 0:
                best[key] = (version, path)
    return best


def installed(ts):
    """name.arch -> newest installed evr."""
    found = {}
    for header in ts.dbMatch():
        key = (text(header[rpm.RPMTAG_NAME]), text(header[rpm.RPMTAG_ARCH]))
        version = tuple(text(part) for part in evr(header))
        if key not in found or rpm.labelCompare(version, found[key]) > 0:
            found[key] = version
    return found


def select(bundle, present, only=None):
    chosen = []
    for (name, arch), (version, path) in sorted(bundle.items()):
        if only is not None and name not in only:
            continue
        current = present.get((name, arch))
        if current is None:
            chosen.append(path)
        elif name not in INSTALL_ONLY and rpm.labelCompare(version, current) > 0:
            chosen.append(path)
    return chosen


def main(argv):
    only = None
    dirs = []
    args = list(argv)
    while args:
        arg = args.pop(0)
        if arg == '--only':
            only = {name.strip() for name in args.pop(0).split(',') if name.strip()}
        else:
            dirs.append(arg)
    if not dirs:
        sys.stderr.write('usage: rpm-sync.py [--only names] DIR [DIR...]\n')
        return 2
    ts = rpm.TransactionSet()
    ts.setVSFlags(rpm._RPMVSF_NOSIGNATURES | rpm._RPMVSF_NODIGESTS)
    bundle = bundled(dirs, ts)
    chosen = select(bundle, installed(ts), only)
    for path in chosen:
        print(path)
    sys.stderr.write('rpm-sync: %d bundled, %d to install\n' % (len(bundle), len(chosen)))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
