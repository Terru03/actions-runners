// Which repos' cached workflow files to drop, decided outside the daemon so it
// can be tested.
//
// The refresh in fleetd.js reconciles files per repo, but only for a repo it can
// still list. A deleted repo 404s on that list; a renamed or transferred one
// still answers under its old name through GitHub's redirect. Either way its
// rows stayed and the lint kept reporting repos that had been gone for weeks.

// Cached repos that are no longer on the owner's roster, or are archived.
// `liveRepos` is the set from this tick's roster refresh; null or empty means the
// refresh failed or came back blank, and nothing is pruned on that evidence.
export function reposToPrune({ cachedRepos, liveRepos }) {
  if (!liveRepos || liveRepos.size === 0) return [];
  return [...new Set(cachedRepos)].filter((repo) => !liveRepos.has(repo)).sort();
}

// A workflow list that fails this way means the repo is gone (or this token can
// no longer see it), not that GitHub had a bad minute. 404 for deleted or hidden,
// 410 for a repo GitHub reports as removed.
export function repoIsGone(err) {
  return err?.status === 404 || err?.status === 410;
}

// One repo's workflow files as they are on each ref, for the lint.
//
// Asking for every listed workflow on every ref cost a counted call per pass for
// each one a ref does not have: a 404 carries no ETag, so it is never free. On
// 2026-12-25 that was 219 calls every 15 minutes, 876 of the 2,480 this daemon
// spent in an hour, and all of its workflow spend. So each ref's folder is listed
// once (one call, a free 304 while nothing in it changed), and a file is
// downloaded only when its blob sha is not the one already held.
//
// `held` is the rows kept from the last pass ({ path, ref, sha, content }).
// `listDir(ref)` resolves the folder's entries ({ path, sha }) and `fetchFile(path,
// ref)` a file ({ sha, content }) or null; both throw with `status` on an error.
// `files` is what to store and `keep` what to leave as it is: a ref or file GitHub
// could not answer for keeps its row, only a 404 says it is gone.
export async function workflowFilesFor({ list, refs, held = [], listDir, fetchFile }) {
  const rowKey = (path, ref) => JSON.stringify([path, ref]);
  const heldBy = new Map(held.map((r) => [rowKey(r.path, r.ref), r]));
  const wanted = (list ?? []).filter((wf) => wf.path?.startsWith('.github/workflows/'));
  const files = [];
  const keep = [];
  let downloaded = 0;
  for (const ref of refs) {
    let shaOf;
    try {
      shaOf = new Map((await listDir(ref) ?? []).map((e) => [e.path, e.sha]));
    } catch (err) {
      if (!repoIsGone(err)) keep.push(...held.filter((r) => r.ref === ref));
      continue;
    }
    for (const wf of wanted) {
      const sha = shaOf.get(wf.path);
      if (!sha) continue;
      const have = heldBy.get(rowKey(wf.path, ref));
      if (have?.sha === sha && have.content != null) {
        files.push({ path: wf.path, ref, name: wf.name ?? null, sha, content: have.content });
        continue;
      }
      try {
        const file = await fetchFile(wf.path, ref);
        if (!file) continue;
        downloaded++;
        files.push({ path: wf.path, ref, name: wf.name ?? null, sha: file.sha, content: file.content });
      } catch (err) {
        if (have && !repoIsGone(err)) keep.push(have);
      }
    }
  }
  return { files, keep, downloaded };
}
