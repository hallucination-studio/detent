// Pure functions. The host supplies only frozen candidates, resource slots and scrubbed reads.
const unknown = { state: 'unknown' };
const blocked = { check: false, delegateReady: false };
const oid = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
export const trailers = meta => 'detent-effect: ' + meta.effectId + '\ndetent-request: ' + meta.requestDigest;
const matches = (text, meta) => typeof text === 'string' && text.trimEnd().endsWith(trailers(meta));
const flags = { issues_events: true, merge_requests_events: true, note_events: true,
  push_events: true, pipeline_events: true, enable_ssl_verification: true };

export function reconcileCreateProject({ reads, input, state }) {
  let cand = reads.project ?? reads.created;
  if (cand == null && Array.isArray(reads.lookup)) {
    const expectedPath = input.path ?? input.name;
    const rows = reads.lookup.filter(row => row?.path === expectedPath &&
      (!input.namespaceId || row.namespace?.id === input.namespaceId));
    if (rows.length !== 1) return unknown;
    cand = rows[0];
  }
  if (!Number.isSafeInteger(cand?.id) || cand.id <= 0 || cand.default_branch !== state.defaultBranch ||
      typeof cand.path_with_namespace !== 'string') return unknown;
  return { state: 'applied', extracted: { id: cand.id, default_branch: cand.default_branch },
    output: { projectId: cand.id, pathWithNamespace: cand.path_with_namespace, defaultBranch: cand.default_branch } };
}

export function interpretPipelines({ input, response }) {
  if (!Array.isArray(response) || (!input.sha && !input.ref)) return unknown;
  let latest;
  for (const row of response) {
    if (input.sha && row?.sha !== input.sha || input.ref && row?.ref !== input.ref) continue;
    if (!Number.isSafeInteger(row.id) || row.id < 1) return unknown;
    if (!latest || row.id > latest.id) latest = row;
  }
  if (!latest) return unknown;
  if (latest.status === 'failed' || latest.status === 'canceled') return { state: 'rejected' };
  return { state: latest.status === 'success' ? 'applied' : 'pending' };
}

export function transformHooks({ data }) {
  return data.map(row => {
    const safe = typeof row.url === 'string' ? row.url.replace('://[private]', '://private.invalid') : '';
    const url = new URL(safe);
    if (!['https:', 'http:'].includes(url.protocol)) throw Error('INVALID_URL');
    const clean = (url.origin + url.pathname).replace('://private.invalid', '://[private]');
    return { id: row.id, url: clean,
      ...Object.fromEntries(Object.keys(flags).map(k => [k, row[k] === true])) };
  });
}

export function prioritizeJobs({ data }) {
  const priority = job => job.allow_failure ? 3 : job.status === 'failed' ? 0 : job.status === 'success' ? 2 : 1;
  return [...data].sort((a, b) => priority(a) - priority(b));
}

function allowedPath(rules, path) {
  if (!path || typeof path !== 'string' || !path.isWellFormed() || /[\\\x00-\x1f\x7f]/.test(path) ||
      path.split('/').some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git')) return false;
  return rules.some(rule => {
    if (rule === '*' || rule === '**' || rule === path) return true;
    const prefix = rule.endsWith('/**') ? rule.slice(0, -2) : rule;
    return prefix.endsWith('/') && path.startsWith(prefix);
  });
}
const permittedBranch = (resource, name) => resource.allowedBranchPrefixes?.some(prefix => name.startsWith(prefix));
function sameProject(mr, resource) {
  return [mr.source_project_id, mr.target_project_id].every(id => id === undefined || id === resource.projectId);
}
function opened({ input, resource, reads: { mr, source } }) {
  const sha = source.commit.id;
  return oid(sha) && mr.state === 'opened' && (!mr.sha || mr.sha === sha) &&
    (!mr.iid || mr.iid === input.mrIid) && sameProject(mr, resource) &&
    mr.target_branch === resource.targetBranch && (!input.expectedSourceSha || input.expectedSourceSha === sha);
}

export function planMergeMr(ctx) {
  const { input, resource, reads: { mr, source, target, lastSource, lastTarget, diff, pipelines, jobs, bridges } } = ctx;
  const sourceSha = source.commit.id, targetSha = target.commit.id;
  const pipeline = pipelines?.[0];
  const mrRef = 'refs/merge-requests/' + input.mrIid + '/head';
  const validPipelineRef = ref => ref === mr.source_branch || ref === mrRef;
  if (!opened(ctx) || !oid(targetSha) || input.expectedTargetSha && targetSha !== input.expectedTargetSha ||
      lastSource.commit.id !== sourceSha || lastTarget.commit.id !== targetSha ||
      mr.draft || mr.work_in_progress || mr.has_conflicts !== false ||
      (resource.promotionOnly ? mr.source_branch !== resource.sourceBranch || input.removeSourceBranch :
        !permittedBranch(resource, mr.source_branch))) return blocked;
  if (diff.overflow !== false || diff.sha !== sourceSha || !diff.changes?.length ||
      !diff.changes.every(change => [change.old_path, change.new_path].every(p => allowedPath(resource.allowedPaths, p))))
    return blocked;
  const allJobs = [...(jobs ?? []), ...(Array.isArray(bridges) ? bridges : [])];
  const jobOk = j => {
    if (j.allow_failure === true) return true;
    if (j.status !== 'success') return false;
    return !j.downstream_pipeline || j.downstream_pipeline.status === 'success';
  };
  const requiredJobs = resource.requiredJobs ?? [];
  const matchingPipeline = Number.isSafeInteger(pipeline?.id) && pipeline.id > 0 &&
    pipeline.sha === sourceSha && validPipelineRef(pipeline.ref);
  if (resource.requireGreenPipeline !== false && (!matchingPipeline || pipeline.status !== 'success' ||
      mr.head_pipeline && (mr.head_pipeline.sha !== sourceSha || mr.head_pipeline.status !== 'success' ||
        mr.head_pipeline.ref && !validPipelineRef(mr.head_pipeline.ref)) ||
      !allJobs.length || !allJobs.every(jobOk))) return blocked;
  if (requiredJobs.length && (!matchingPipeline ||
      !requiredJobs.every(name => allJobs.some(j => j.name === name && jobOk(j) && !j.allow_failure))))
    return blocked;
  const state = { sourceSha, targetSha, sourceBranch: mr.source_branch, targetBranch: mr.target_branch,
    ...(matchingPipeline && { pipelineId: pipeline.id }), mrIid: input.mrIid };
  return { version: sourceSha + ':' + targetSha, state, payload: state,
    delegateReady: resource.promotionOnly === true && resource.autoMerge !== false,
    impact: '合入 !' + input.mrIid + '，从 ' + mr.source_branch + ' 到 ' + mr.target_branch + '。' };
}

export function reconcileMergeMr({ reads: { mr, commit }, resource, state }) {
  const { sourceSha, targetSha, sourceBranch, targetBranch, mrIid } = state;
  const isSquash = mr.squash === true && (mr.squash_commit_sha === commit?.id || mr.merge_commit_sha === commit?.id);
  const hasSource = commit?.id === sourceSha || Array.isArray(commit?.parent_ids) && commit.parent_ids.includes(sourceSha);
  if (mr.state !== 'merged' || mr.iid && mr.iid !== mrIid || !sameProject(mr, resource) ||
      mr.source_branch !== sourceBranch || mr.target_branch !== targetBranch || mr.sha && mr.sha !== sourceSha ||
      !oid(mr.merge_commit_sha) || commit?.id !== mr.merge_commit_sha || !Array.isArray(commit.parent_ids) ||
      !hasSource && !(isSquash && mr.sha === sourceSha)) return unknown;
  const firstParentSha = commit.parent_ids[0];
  if (!oid(firstParentSha)) return unknown;
  return { state: 'applied', output: { mergeCommitSha: commit.id, firstParentSha, sourceSha, targetSha },
    ...(firstParentSha !== targetSha && { detail: 'CONCURRENT_TARGET_ADVANCE:' + firstParentSha }) };
}

export function planOpenMr({ resource, input, reads }) {
  const sourceBranch = input.sourceBranch ?? resource.sourceBranch;
  const sourceSha = reads.source.commit.id;
  if (sourceSha !== input.expectedSourceSha || reads.opened.length !== 0 ||
      (resource.promotionOnly ? sourceBranch !== resource.sourceBranch : !permittedBranch(resource, sourceBranch))) return blocked;
  return { version: sourceSha, state: { sourceBranch, sourceSha, title: input.title ?? sourceBranch + ' → ' + resource.targetBranch },
    delegateReady: resource.promotionOnly === true && resource.autoMerge !== false && !input.title };
}

export function reconcileOpenMr({ resource, reads, state, meta }) {
  const found = reads.opened.filter(mr => mr.state === 'opened' && sameProject(mr, resource) &&
    mr.source_branch === state.sourceBranch && mr.target_branch === resource.targetBranch &&
    mr.sha === state.sourceSha && matches(mr.description, meta));
  return found.length === 1 ? { state: 'applied', output: { mrIid: found[0].iid, sourceSha: state.sourceSha } } : unknown;
}

export function planBranch({ reads, input, resource }) {
  const sha = reads.commit.id;
  return oid(sha) && (!oid(input.ref) || input.ref === sha) && permittedBranch(resource, input.branch) ?
    { version: sha, state: { sha }, payload: { sha } } : blocked;
}

export function planCreateTagAndRelease({ reads: { commit, tag, release }, input }) {
  const sha = commit.id;
  if (!oid(sha) || oid(input.ref) && input.ref !== sha || tag && tag.commit?.id !== sha ||
      release && (release.tag_name !== input.tagName || release.commit?.id !== sha)) return blocked;
  return { version: sha, state: { sha, tagged: !!tag, released: !!release }, payload: { sha } };
}

export function reconcileRelease({ reads: { tag, release }, state, input }) {
  return tag?.commit?.id === state.sha && release?.tag_name === input.tagName && release.commit?.id === state.sha ?
    { state: 'applied', output: { tagName: input.tagName, commitSha: state.sha } } : unknown;
}

export function planConfigureWebhook({ reads, resource }) {
  const url = new URL(resource.webhookUrl);
  const found = reads.hooks.filter(row => row.url === url.href);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || found.length > 1 ||
      found.length && !Number.isSafeInteger(found[0].id)) return blocked;
  return { state: { events: { url: url.href, ...flags }, hookId: found[0]?.id } };
}

export function reconcileWebhook({ reads, state }) {
  const found = reads.hooks.filter(row => row.url === state.events.url);
  return found.length === 1 && (!state.hookId || found[0].id === state.hookId) &&
    Object.keys(flags).every(k => found[0][k] === true) ? { state: 'applied' } : unknown;
}

// Self-contained safe YAML parser (runIsolatedModule disallows external imports).
// Handles block scalars (|/>), shell ||, flow arrays/maps, !reference, and bounded anchors/aliases.
function parseSafeYamlDocs(source, fail) {
  const text = source.replace(/\r\n?/g, '\n');
  if (text.includes('\0') || text.length > 2 * 1024 * 1024) fail();
  const lines = text.split('\n');
  const anchors = new Map();
  let aliasCount = 0, nodeCount = 0;
  const bump = () => { if (++nodeCount > 5000) fail(); };
  const forbidden = key => ['__proto__', 'constructor', 'prototype'].includes(key);

  const indentOf = raw => {
    let i = 0;
    while (i < raw.length && raw[i] === ' ') i++;
    if (raw[i] === '\t') fail();
    return i;
  };
  const stripComment = s => {
    let q = null;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (q === '"') {
        if (ch === '\\') i++;
        else if (ch === '"') q = null;
      } else if (q === "'") {
        if (ch === "'") { if (s[i + 1] === "'") i++; else q = null; }
      } else if (ch === '"' || ch === "'") q = ch;
      else if (ch === '#' && (i === 0 || s[i - 1] === ' ' || s[i - 1] === '\t')) return s.slice(0, i).trimEnd();
    }
    return s.trimEnd();
  };
  const unescapeDouble = raw => raw.replace(/\\(u[0-9a-fA-F]{4}|["\\/bfnrt0])/g, (_, e) => {
    if (e[0] === 'u') return String.fromCharCode(parseInt(e.slice(1), 16));
    return ({ '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', '0': '\0' })[e];
  });
  const plainScalar = s => {
    if (s === '' || s === 'null' || s === 'Null' || s === 'NULL' || s === '~') return null;
    if (s === 'true' || s === 'True' || s === 'TRUE') return true;
    if (s === 'false' || s === 'False' || s === 'FALSE') return false;
    if (/^-?(?:0|[1-9]\d*)$/.test(s)) { const n = Number(s); return Number.isSafeInteger(n) ? n : s; }
    if (/^-?\d+\.\d+$/.test(s)) return Number(s);
    return s;
  };
  const splitPrefix = s => {
    let rest = s.trimStart(), anchor, tag;
    for (let i = 0; i < 2; i++) {
      if (rest[0] === '&') {
        const m = /^&([^\s,[\]{}]+)(?:\s+|$)/.exec(rest);
        if (!m || anchor) fail();
        anchor = m[1]; rest = rest.slice(m[0].length);
      } else if (rest[0] === '!') {
        const m = /^(!reference|!!(?:str|bool|int|null))(?:\s+|$)/.exec(rest);
        if (!m || tag) fail();
        tag = m[1]; rest = rest.slice(m[0].length);
      } else break;
    }
    return { anchor, tag, rest };
  };
  const resolveAlias = (name, active) => {
    if (!anchors.has(name) || active.has(name) || ++aliasCount > 200) fail();
    const copy = (v, d) => {
      bump();
      if (d > 32) fail();
      if (Array.isArray(v)) return v.map(x => copy(x, d + 1));
      if (v && typeof v === 'object') {
        const out = {};
        for (const [k, val] of Object.entries(v)) out[k] = copy(val, d + 1);
        return out;
      }
      return v;
    };
    active.add(name);
    const val = copy(anchors.get(name), 0);
    active.delete(name);
    return val;
  };
  const applyMerge = (target, src) => {
    const items = Array.isArray(src) ? src : [src];
    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) fail();
      for (const [k, v] of Object.entries(item)) {
        if (forbidden(k)) fail();
        if (!Object.hasOwn(target, k)) target[k] = v;
      }
    }
  };
  const parseFlow = (src, depth) => {
    let i = 0;
    const skipWs = () => {
      while (i < src.length) {
        const c = src[i];
        if (c === ' ' || c === '\t' || c === '\n') i++;
        else if (c === '#' && (i === 0 || /\s/.test(src[i - 1]))) { while (i < src.length && src[i] !== '\n') i++; }
        else break;
      }
    };
    const readQuoted = q => {
      i++; let out = '';
      while (i < src.length) {
        const c = src[i++];
        if (q === "'") { if (c === "'") { if (src[i] === "'") { out += "'"; i++; } else return out; } else out += c; }
        else { if (c === '\\') { if (i >= src.length) fail(); out += '\\' + src[i++]; } else if (c === '"') return unescapeDouble(out); else out += c; }
      }
      fail();
    };
    const readValue = d => {
      bump(); if (d > 32) fail(); skipWs();
      if (i >= src.length) fail();
      let anchor, tag;
      for (let k = 0; k < 2; k++) {
        if (src[i] === '&' || src[i] === '!') {
          const slice = src.slice(i);
          const m = src[i] === '&' ? /^&([^\s,[\]{}]+)/.exec(slice) : /^(!reference|!!(?:str|bool|int|null))/.exec(slice);
          if (!m) fail();
          if (src[i] === '&') anchor = m[1]; else tag = m[1];
          i += m[0].length; skipWs();
        }
      }
      let val;
      if (src[i] === '*') {
        const m = /^\*([^\s,[\]{}]+)/.exec(src.slice(i));
        if (!m) fail();
        i += m[0].length; val = resolveAlias(m[1], new Set());
      } else if (src[i] === '[') {
        i++; const arr = []; skipWs();
        while (src[i] !== ']') {
          if (i >= src.length) fail();
          arr.push(readValue(d + 1)); skipWs();
          if (src[i] === ',') { i++; skipWs(); } else if (src[i] !== ']') fail();
        }
        i++; val = arr;
      } else if (src[i] === '{') {
        i++; const obj = {}; const seen = new Set(); skipWs();
        while (src[i] !== '}') {
          if (i >= src.length) fail();
          let key;
          if (src[i] === '"' || src[i] === "'") key = readQuoted(src[i]);
          else {
            const start = i;
            while (i < src.length && !/[:,\n}]/.test(src[i])) i++;
            key = src.slice(start, i).trim();
          }
          skipWs(); if (src[i] !== ':') fail(); i++;
          if (!key || forbidden(key) || seen.has(key)) fail();
          seen.add(key);
          const v = readValue(d + 1);
          if (key === '<<') applyMerge(obj, v); else obj[key] = v;
          skipWs(); if (src[i] === ',') { i++; skipWs(); } else if (src[i] !== '}') fail();
        }
        i++; val = obj;
      } else if (src[i] === '"' || src[i] === "'") {
        val = readQuoted(src[i]);
      } else {
        const start = i;
        while (i < src.length && !/[,\]{}\n]/.test(src[i])) {
          if (src[i] === '#' && i > start && /\s/.test(src[i - 1])) break;
          i++;
        }
        const raw = src.slice(start, i).trim();
        if (!raw) fail();
        val = tag === '!!str' ? raw : plainScalar(raw);
      }
      if (anchor) anchors.set(anchor, val);
      return val;
    };
    const result = readValue(depth);
    skipWs();
    if (i !== src.length) fail();
    return result;
  };
  const collectFlow = (firstText, startLine) => {
    let buf = firstText, idx = startLine, depth = 0, q = null;
    const scan = s => {
      for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (q === '"') { if (c === '\\') i++; else if (c === '"') q = null; }
        else if (q === "'") { if (c === "'") { if (s[i + 1] === "'") i++; else q = null; } }
        else if (c === '"' || c === "'") q = c;
        else if (c === '#' && (i === 0 || /\s/.test(s[i - 1]))) break;
        else if (c === '[' || c === '{') depth++;
        else if (c === ']' || c === '}') depth--;
      }
    };
    scan(firstText);
    while (depth > 0) {
      if (++idx >= lines.length) fail();
      buf += '\n' + lines[idx];
      scan(lines[idx]);
    }
    if (depth !== 0 || q !== null) fail();
    return { text: buf, nextIdx: idx + 1 };
  };
  const parseInline = (raw, lineIdx, depth, tag) => {
    const t = raw.trim();
    if (t.startsWith('[') || t.startsWith('{')) {
      const flow = collectFlow(t, lineIdx);
      return { value: parseFlow(flow.text, depth), nextIdx: flow.nextIdx };
    }
    if (t.startsWith('*')) {
      const m = /^\*([^\s]+)$/.exec(t);
      if (!m) fail();
      return { value: resolveAlias(m[1], new Set()), nextIdx: lineIdx + 1 };
    }
    if (t.startsWith('"')) {
      let i = 1;
      while (i < t.length) { if (t[i] === '\\') i += 2; else if (t[i] === '"') break; else i++; }
      if (i !== t.length - 1) fail();
      return { value: unescapeDouble(t.slice(1, i)), nextIdx: lineIdx + 1 };
    }
    if (t.startsWith("'")) {
      let i = 1;
      while (i < t.length) { if (t[i] === "'") { if (t[i + 1] === "'") i += 2; else break; } else i++; }
      if (i !== t.length - 1) fail();
      return { value: t.slice(1, i).replaceAll("''", "'"), nextIdx: lineIdx + 1 };
    }
    return { value: tag === '!!str' ? t : plainScalar(t), nextIdx: lineIdx + 1 };
  };
  const splitKeyValue = s => {
    let q = null;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (q === '"') { if (c === '\\') i++; else if (c === '"') q = null; }
      else if (q === "'") { if (c === "'") { if (s[i + 1] === "'") i++; else q = null; } }
      else if (c === '"' || c === "'") q = c;
      else if (c === ':' && (i + 1 === s.length || s[i + 1] === ' ')) {
        const rawKey = s.slice(0, i).trim();
        let key = rawKey;
        if ((rawKey.startsWith('"') && rawKey.endsWith('"') && rawKey.length >= 2)) key = unescapeDouble(rawKey.slice(1, -1));
        else if ((rawKey.startsWith("'") && rawKey.endsWith("'") && rawKey.length >= 2)) key = rawKey.slice(1, -1).replaceAll("''", "'");
        return { key, rest: s.slice(i + 1).trimStart() };
      }
    }
    return null;
  };
  const parseBlockScalar = (header, startIdx, parentIndent) => {
    const m = /^([|>])([1-9])?([+-])?(?:\s+#.*)?$/.exec(header);
    if (!m) fail();
    const folded = m[1] === '>';
    const explicitIndent = m[2] ? parentIndent + Number(m[2]) : undefined;
    let idx = startIdx, contentIndent = explicitIndent;
    const collected = [];
    while (idx < lines.length) {
      const raw = lines[idx];
      if (/^\s*$/.test(raw)) { collected.push(''); idx++; continue; }
      const ind = indentOf(raw);
      if (contentIndent === undefined) {
        if (ind <= parentIndent) break;
        contentIndent = ind;
      }
      if (ind < contentIndent) break;
      collected.push(raw.slice(contentIndent));
      idx++;
    }
    while (collected.length && collected.at(-1) === '') collected.pop();
    return { value: collected.join(folded ? ' ' : '\n'), nextIdx: idx };
  };
  const skipBlank = idx => {
    while (idx < lines.length) {
      const raw = lines[idx];
      if (/^\s*(?:#.*)?$/.test(raw)) idx++;
      else break;
    }
    return idx;
  };
  const parseNode = (idx, parentIndent, depth, inlineText) => {
    bump(); if (depth > 32) fail();
    if (inlineText !== undefined) {
      const { anchor, tag, rest } = splitPrefix(inlineText);
      let res;
      if (/^[|>][1-9+-]*(?:\s+#.*)?$/.test(rest)) res = parseBlockScalar(rest, idx + 1, parentIndent);
      else if (rest) res = parseInline(rest, idx, depth + 1, tag);
      else {
        const next = skipBlank(idx + 1);
        if (next >= lines.length || indentOf(lines[next]) <= parentIndent && !/^\s*-/.test(lines[next])) res = { value: null, nextIdx: next };
        else if (indentOf(lines[next]) < parentIndent) res = { value: null, nextIdx: next };
        else if (indentOf(lines[next]) === parentIndent) {
          const line = stripComment(lines[next]).trimStart();
          res = line.startsWith('- ') || line === '-' ? parseBlock(next, parentIndent, depth + 1) : { value: null, nextIdx: next };
        } else res = parseBlock(next, indentOf(lines[next]), depth + 1);
      }
      if (anchor) anchors.set(anchor, res.value);
      return res;
    }
    return parseBlock(idx, parentIndent, depth);
  };
  const parseBlock = (startIdx, blockIndent, depth) => {
    bump(); if (depth > 32) fail();
    let idx = skipBlank(startIdx);
    if (idx >= lines.length) return { value: null, nextIdx: idx };
    const firstRaw = stripComment(lines[idx]);
    const firstTrim = firstRaw.slice(blockIndent);
    if (firstTrim === '-' || firstTrim.startsWith('- ')) {
      const arr = [];
      while (idx < lines.length) {
        idx = skipBlank(idx);
        if (idx >= lines.length) break;
        const ind = indentOf(lines[idx]);
        if (ind < blockIndent) break;
        if (ind > blockIndent) fail();
        const line = stripComment(lines[idx]).slice(blockIndent);
        if (line !== '-' && !line.startsWith('- ')) break;
        const afterDash = line === '-' ? '' : line.slice(2);
        const itemIndent = blockIndent + 2;
        if (!afterDash.trim()) {
          const next = skipBlank(idx + 1);
          if (next >= lines.length || indentOf(lines[next]) <= blockIndent) { arr.push(null); idx = next; }
          else { const sub = parseBlock(next, indentOf(lines[next]), depth + 1); arr.push(sub.value); idx = sub.nextIdx; }
        } else {
          const kv = splitKeyValue(afterDash);
          if (kv && !afterDash.trimStart().startsWith('[' ) && !afterDash.trimStart().startsWith('{') &&
              !afterDash.trimStart().startsWith('!') && !afterDash.trimStart().startsWith('&')) {
            const obj = {}; const seen = new Set();
            if (!kv.key || forbidden(kv.key)) fail();
            seen.add(kv.key);
            const firstVal = parseNode(idx, blockIndent + 1, depth + 1, kv.rest);
            if (kv.key === '<<') applyMerge(obj, firstVal.value); else obj[kv.key] = firstVal.value;
            idx = firstVal.nextIdx;
            while (idx < lines.length) {
              idx = skipBlank(idx);
              if (idx >= lines.length) break;
              const subInd = indentOf(lines[idx]);
              if (subInd < itemIndent) break;
              if (subInd > itemIndent) fail();
              const subLine = stripComment(lines[idx]).slice(itemIndent);
              const subKv = splitKeyValue(subLine);
              if (!subKv || !subKv.key || forbidden(subKv.key) || seen.has(subKv.key)) fail();
              seen.add(subKv.key);
              const sv = parseNode(idx, itemIndent, depth + 1, subKv.rest);
              if (subKv.key === '<<') applyMerge(obj, sv.value); else obj[subKv.key] = sv.value;
              idx = sv.nextIdx;
            }
            arr.push(obj);
          } else {
            const item = parseNode(idx, blockIndent, depth + 1, afterDash);
            arr.push(item.value); idx = item.nextIdx;
          }
        }
      }
      return { value: arr, nextIdx: idx };
    }
    const obj = {}; const seen = new Set();
    while (idx < lines.length) {
      idx = skipBlank(idx);
      if (idx >= lines.length) break;
      if (/^(?:---|\.\.\.)(?:\s|$)/.test(lines[idx])) break;
      const ind = indentOf(lines[idx]);
      if (ind < blockIndent) break;
      if (ind > blockIndent) fail();
      const line = stripComment(lines[idx]).slice(blockIndent);
      const kv = splitKeyValue(line);
      if (!kv || !kv.key || forbidden(kv.key) || seen.has(kv.key)) fail();
      seen.add(kv.key);
      const val = parseNode(idx, blockIndent, depth + 1, kv.rest);
      if (kv.key === '<<') applyMerge(obj, val.value); else obj[kv.key] = val.value;
      idx = val.nextIdx;
    }
    return { value: obj, nextIdx: idx };
  };

  const docs = [];
  let idx = 0;
  while (idx < lines.length) {
    idx = skipBlank(idx);
    if (idx >= lines.length) break;
    if (/^---(?:\s|$)/.test(lines[idx])) { idx++; continue; }
    if (/^\.\.\.(?:\s|$)/.test(lines[idx])) { idx++; continue; }
    const ind = indentOf(lines[idx]);
    if (ind !== 0) fail();
    const res = parseBlock(idx, 0, 0);
    docs.push(res.value);
    idx = res.nextIdx;
  }
  if (!docs.length) fail();
  return docs;
}

export function verifyNoGateWeakening(files, deleteFiles = []) {
  const denied = () => { throw Error('SELF_REPAIR_WEAKENS_GATE'); };
  const tests = /(?:^|\/)(?:__tests__\/.*|tests?\/.*|.*\.(?:test|spec)\.[a-z0-9]+|test_[^/]+\.py|[^/]+_test\.(?:go|py|rs))$/i;
  for (const path of [...deleteFiles, ...Object.keys(files).filter(p => files[p] === null)])
    if (path === '.gitlab-ci.yml' || tests.test(path)) denied();
  const ci = files['.gitlab-ci.yml'];
  if (ci === undefined) return;
  function gate(key, value) {
    if (key === 'allow_failure' && String(value).toLowerCase() !== 'false' ||
        key === 'when' && !['always', 'on_success', 'on_failure', 'delayed'].includes(value)) denied();
  }
  function inspect(value) {
    if (value && typeof value === 'object') for (const [key, field] of Object.entries(value)) {
      gate(key, field);
      inspect(field);
    }
  }
  if (ci.trimStart().startsWith('{')) {
    const obj = JSON.parse(ci);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || !Object.keys(obj).length) denied();
    return inspect(obj);
  }
  for (const doc of parseSafeYamlDocs(ci, denied)) inspect(doc);
}

export async function planCommit(ctx) {
  const { input, reads, resource, meta } = ctx;
  const init = !!reads.project;
  const { files, deleteFiles = [], fileModes = {}, binaryFiles = {} } = input;
  const branch = init ? resource.defaultBranch : reads.mr.source_branch;
  const sourceSha = reads.source?.commit.id;
  const delegated = meta?.delegatedAutoApprove === true;
  if (init) {
    if (reads.project.empty_repo !== true || input.defaultBranch && input.defaultBranch !== branch) return blocked;
  } else {
    if (!opened(ctx) || !permittedBranch(resource, branch) || reads.latest.commit.id !== sourceSha) return blocked;
    if (delegated) {
      const mr = reads.mr;
      if (!resource.botId || mr.author?.id !== resource.botId || !branch.startsWith('detent/') ||
          mr.source_project_id !== resource.projectId || mr.head_pipeline?.sha !== sourceSha ||
          mr.head_pipeline.status !== 'failed') return blocked;
      verifyNoGateWeakening(files, [...deleteFiles, ...Object.keys(binaryFiles)]);
    }
  }
  const paths = [...Object.keys(files), ...Object.keys(binaryFiles), ...deleteFiles].sort();
  const modes = ['100644', '100755'];
  for (const [path, mode] of Object.entries(fileModes)) {
    if (!modes.includes(mode) || files[path] == null && !Object.hasOwn(binaryFiles, path)) return blocked;
  }
  for (const [path, entry] of Object.entries(binaryFiles)) {
    if (entry?.encoding !== 'base64' || typeof entry.content !== 'string' || !modes.includes(entry.mode) ||
        fileModes[path] && fileModes[path] !== entry.mode) return blocked;
    const bytes = Buffer.from(entry.content, 'base64');
    if (bytes.length !== entry.size || bytes.toString('base64') !== entry.content ||
        Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex') !== entry.sha256) return blocked;
  }
  if (!paths.length || paths.length > 512 || new Set(paths).size !== paths.length) return blocked;
  const actions = paths.map((file_path, index) => {
    const binary = Object.hasOwn(binaryFiles, file_path) ? binaryFiles[file_path] : undefined;
    const content = binary?.content ?? (Object.hasOwn(files, file_path) ? files[file_path] : null);
    const mode = binary?.mode ?? fileModes[file_path];
    const existing = reads['file_' + index];
    if (!allowedPath(resource.allowedPaths, file_path) || content === null && (init || !existing) ||
        content !== null && (content.includes('\0') || !content.isWellFormed()) ||
        existing && !oid(existing.last_commit_id)) throw Error('INVALID_TREE');
    return { file_path, action: content === null ? 'delete' : existing ? 'update' : 'create',
      ...(binary && { encoding: 'base64' }), ...(mode && { execute_filemode: mode === '100755' }),
      ...(content !== null && { content }), ...(existing && { last_commit_id: existing.last_commit_id }) };
  });
  return { version: sourceSha ?? 'empty', state: { branch, sourceSha, actions },
    payload: { sourceBranch: branch, sourceSha, ...(!init && input.mrIid !== undefined && { mrIid: input.mrIid }) },
    delegateReady: !init && delegated };
}

export function reconcileCommit({ reads, state, meta }) {
  const commits = reads.commits ?? [reads.head.commit];
  const found = commits.filter(c => oid(c.id) && matches(c.message, meta) &&
    (!state.sourceSha || c.parent_ids?.[0] === state.sourceSha));
  return found.length === 1 ? { state: 'applied', output: { branch: state.branch, commitSha: found[0].id } } : unknown;
}

export function renderCommit({ input, state, meta }) {
  return [{ operation: 'create_commit', method: 'POST', path: '/projects/{resource.projectId}/repository/commits',
    json: { branch: state.branch, actions: state.actions, commit_message: input.commitMessage + '\n\n' + trailers(meta) } }];
}
