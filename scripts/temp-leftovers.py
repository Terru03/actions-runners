#!/usr/bin/env python3
"""Empty folders that test suites left in the user's temp folder: count them, or remove them.

  scripts/temp-leftovers.py --names "myapp-test-* tmp????????/fixtures"           # dry run
  scripts/temp-leftovers.py --names "..." --list /tmp/leftovers.txt               # ...and every name
  scripts/temp-leftovers.py --names "..." --apply                                 # remove them

Every night macOS deletes the files in a user's temp folder that nothing used for
three days, and leaves the folders they were in until a restart. A CI host
restarts rarely: two hosts held 57,000 and 82,000 items after nine days
(2026-12-22), and whatever lists the folder (a Finder window left open on it)
paid for all of them. A suite should remove what it makes; this takes the empty
folders left when a job is canceled or a suite does not. It frees no disk space.

The folder also holds what running apps need, so an item goes only when ALL of
these hold:
  - its name matches one of the names given. There is no built-in list, and a
    pattern that would match the system's own folders is refused;
  - it is a folder with no file in it, at any depth. It is removed with rmdir,
    which cannot delete a file, not even one written a moment ago;
  - neither it nor any folder inside it changed for --days days. (The nightly
    sweep changes them, so a leftover goes about a week after it was made.);
  - no process has it, or anything inside it, open or as its working folder, or
    names it on its command line. If either cannot be read, nothing is removed;
  - it belongs to this user.

A name is a shell pattern for an item directly in the folder. For a name any
tool could have made (tmp????????), say what it holds after a slash:
  tmp????????/fixtures   only one that holds an item named fixtures
  tmp????????/           only one that holds nothing at all
"""
import argparse
import fnmatch
import os
import re
import subprocess
import sys
import time

# Never a leftover. A pattern that matches one of these is too wide to trust.
SYSTEM = ("com.apple.parsecd", "TemporaryItems", "homed", "hsperfdata_user", "itemreplacementd")


def parse_names(text):
    names = []
    for word in text.split():
        name, slash, inside = word.partition("/")
        if not name or "/" in inside or any(fnmatch.fnmatchcase(s, name) for s in SYSTEM):
            sys.exit(f"temp-leftovers: refusing the pattern {word!r}: too wide, or not a name")
        names.append((word, name, inside if slash else None))
    return names


def matching(item, names):
    """The first pattern this item answers to, or None."""
    for word, name, inside in names:
        if not fnmatch.fnmatchcase(item.name, name):
            continue
        if inside is None:
            return word
        if not item.is_dir(follow_symlinks=False):
            continue
        try:
            held = os.listdir(item.path)
        except OSError:
            continue
        if (inside == "" and not held) or (inside and any(fnmatch.fnmatchcase(h, inside) for h in held)):
            return word
    return None


def verdict(path, cutoff):
    """"old", or why the folder stays: "files" in it, or "recent"."""
    found = "old"
    for folder, dirs, files in os.walk(path, onerror=fail):
        if files or any(os.path.islink(os.path.join(folder, d)) for d in dirs):
            return "files"
        st = os.lstat(folder)
        if max(st.st_mtime, st.st_ctime) > cutoff:
            found = "recent"
    return found


def fail(error):
    raise error


def in_use(folder):
    """Names of the folder's items a process has open or names, or None when that cannot be read."""
    used = set()
    roots = {folder, os.path.realpath(folder)}
    roots |= {r[len("/private"):] for r in roots if r.startswith("/private/")}
    try:
        # lsof exits 1 for files it could not stat, so its output decides: this
        # process itself always has something open.
        files = subprocess.run(["lsof", "-nP", "-u", str(os.getuid()), "-Fn"],
                               capture_output=True, text=True, errors="replace", timeout=240).stdout
        lines = subprocess.run(["ps", "-axww", "-o", "command="],
                               capture_output=True, text=True, errors="replace", timeout=60, check=True).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    if not files.strip() or not lines.strip():
        return None
    for text in (files, lines):
        # "$TMPDIR/name" reads "T//name" on a command line: TMPDIR ends in a slash.
        text = re.sub("/{2,}", "/", text)
        for root in roots:
            for piece in text.split(root + "/")[1:]:
                used.add(piece.split("\n", 1)[0].split("/", 1)[0].split(" ", 1)[0].strip("\"'"))
    return used


def remove(path):
    """rmdir from the inside out: a folder that got a file meanwhile stays, with the file."""
    for folder, _, _ in os.walk(path, topdown=False, onerror=fail):
        try:
            os.rmdir(folder)
        except PermissionError:
            os.chmod(os.path.dirname(folder), 0o700)  # a test's read-only folder
            os.rmdir(folder)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dir", default="", help="default: the user's temp folder")
    ap.add_argument("--names", required=True, help="space-separated patterns")
    ap.add_argument("--days", type=float, default=4, help="untouched this long (at least 1; default 4)")
    ap.add_argument("--list", default="", help="write every name that qualifies to this file")
    ap.add_argument("--apply", action="store_true", help="remove them (default: only say)")
    a = ap.parse_args()

    names = parse_names(a.names)
    folder = a.dir or subprocess.run(["getconf", "DARWIN_USER_TEMP_DIR"], capture_output=True, text=True).stdout.strip()
    if not folder or not os.path.isdir(folder):
        sys.exit("temp-leftovers: no temp folder")
    folder = os.path.realpath(folder)
    cutoff = time.time() - max(1.0, a.days) * 86400

    used = in_use(folder)
    if used is None:
        print("    changing nothing: could not read which files are open")
        return 0

    total = 0
    rows = {word: {"old": 0, "recent": 0, "files": 0, "in use": 0} for word, _, _ in names}
    found = []
    for item in os.scandir(folder):
        total += 1
        word = matching(item, names)
        if word is None:
            continue
        try:
            st = item.stat(follow_symlinks=False)
            if st.st_uid != os.getuid() or not item.is_dir(follow_symlinks=False):
                continue
            why = "in use" if item.name in used else verdict(item.path, cutoff)
        except OSError:
            continue  # gone, or not readable: not ours to judge
        rows[word][why] += 1
        if why == "old":
            found.append((word, time.strftime("%Y-%m-%d", time.localtime(getattr(st, "st_birthtime", st.st_mtime))), item.path))

    failed = 0
    if a.apply:
        for word, _, path in found:
            try:
                remove(path)
            except OSError as e:
                failed += 1
                rows[word]["old"] -= 1
                print(f"    kept {os.path.basename(path)}: {e.strerror}")
    if a.list:
        with open(a.list, "w") as out:
            for word, made, path in sorted(found):
                out.write(f"{word}\t{made}\t{os.path.basename(path)}\n")

    print(f"    {'empty':>6} {'recent':>7} {'files':>6} {'in use':>6}   (only the first column goes)")
    for word, r in sorted(rows.items(), key=lambda row: -row[1]["old"]):
        if any(r.values()):
            print(f"    {r['old']:>6} {r['recent']:>7} {r['files']:>6} {r['in use']:>6}   {word}")
    n = sum(r["old"] for r in rows.values())
    verb = "removed" if a.apply else "[dry-run] would remove"
    print(f"    {verb} {n} empty folders of {total} items" + (f"; {failed} could not be removed" if failed else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
