"""Local GFA console CLI for gfa-family skill.
Supports auto-relogin via 0600 local creds, full family/child/mother lifecycle,
2FA/phone-verify, OAuth/AdsPower consent, and RT export.
"""
import argparse
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import sys
import time
import urllib.request as http
from urllib.error import HTTPError
from urllib.parse import urlencode

ROOT_URL = "http://127.0.0.1:3001/api/"
BASE = ROOT_URL + "console/"
CONFIG_DIR = Path.home() / ".config/gfa-local"
SESSION = CONFIG_DIR / "family-session"
CREDS = CONFIG_DIR / "admin-creds.json"
DEFAULT_RT_EXPORT = CONFIG_DIR / "rt-export.txt"
MANIFEST = CONFIG_DIR / "export-manifest.json"
EXPORTS = {
    "child-rt": ("GFA-可用子号RT", "json"),
    "mothers": ("GFA-未归档母号全景", "json"),
    "archived": ("GFA-已归档账号原因汇总", "txt"),
}
ARCHIVE_REASONS = {
    "ag-disabled": "AG_DISABLED", "google-disabled": "GOOGLE_DISABLED",
    "phone-after-totp": "PHONE_AFTER_TOTP", "password-invalid": "PASSWORD_INVALID",
    "verify-stuck": "VERIFY_REQUIRED", "reauth-failed": "REAUTH_FAILED",
}
CHILD = "agent-accounts"
GROUP = "family-groups"
TASK_FIELDS = "id type status stage retryAt attempt lastErrorCode lastErrorMessage updatedAt"
ACTIVE_TASK_STATES = ("RUNNING", "PENDING", "QUEUED", "FAILED_RETRYABLE")


class NoRedirect(http.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def _opener():
    return http.build_opener(http.ProxyHandler({}), NoRedirect())


def write_secret_file(path, content):
    target = Path(path).expanduser()
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0)
    with os.fdopen(os.open(target, flags, 0o600), "w", encoding="utf-8") as f:
        os.fchmod(f.fileno(), 0o600)
        f.write(content)
    return str(target)


def _raw_request(url, method=None, body=None, token=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = "Bearer " + token
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = http.Request(url, data=data, headers=headers, method=method)
    # Generation probes and interactive OAuth can block past the usual 30s.
    timeout = 30
    if url.endswith(("/batch-check-health", "/batch-check-verification", "/bulk-import")):
        timeout = 1800
    elif url.endswith(("/check-health", "/pair")) or "/manual-window/" in url:
        timeout = 180
    with _opener().open(req, timeout=timeout) as res:
        raw = res.read().decode("utf-8")
        return json.loads(raw) if raw.strip() else {}


def _auto_login():
    if not CREDS.exists():
        return None
    try:
        creds = json.loads(CREDS.read_text(encoding="utf-8"))
        email = str(creds.get("email", "")).strip()
        password = str(creds.get("password", ""))
    except (OSError, ValueError):
        return None
    if not email or not password:
        return None
    res = _raw_request(BASE + "auth/login", method="POST", body={"email": email, "password": password})
    token = str(res.get("accessToken", "")).strip()
    if not token:
        return None
    write_secret_file(SESSION, token)
    return token


def _get_token():
    if SESSION.exists():
        tok = SESSION.read_text(encoding="utf-8").strip()
        if tok:
            return tok
    tok = _auto_login()
    if tok:
        return tok
    raise SystemExit("缺少本机控制台会话且未保存自动续登凭据，请先执行一次 login <管理员邮箱> --save < <密码文件>")


def api(path, body=None, method=None, auth=True):
    url = BASE + path
    if not auth:
        return _raw_request(url, method=method, body=body)
    token = _get_token()
    try:
        return _raw_request(url, method=method, body=body, token=token)
    except HTTPError as e:
        if e.code == 401:
            new_token = _auto_login()
            if new_token:
                return _raw_request(url, method=method, body=body, token=new_token)
        raise


def fields(obj, names):
    return {k: obj.get(k) for k in names.split()}


def http_error_message(error):
    raw = error.read().decode("utf-8", errors="replace")
    try:
        data = json.loads(raw)
        message = (data.get("message") or data.get("error")) if isinstance(data, dict) else None
    except ValueError:
        message = raw.strip()
    if isinstance(message, list):
        message = "；".join(map(str, message))
    detail = str(message or error.reason)
    hint = "，请用 login <管理员邮箱> --save 更新凭据" if error.code == 401 else ""
    return f"GFA HTTP {error.code}，{detail}{hint}"


def emit(obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def exact(rows, key, value, label="邮箱或组 ID"):
    matches = [r for r in rows if str(r.get(key, "")).casefold() == value.casefold()]
    if not value or len(matches) != 1:
        raise SystemExit(f"未找到唯一匹配，请核对{label}")
    return matches[0]


def ident(value):
    if not value or not re.fullmatch(r"[A-Za-z0-9_-]+", value):
        raise SystemExit("无效 ID")
    return value


def snapshot(email="", include_archived=False, recent=True):
    archived = "?includeArchived=true" if email or include_archived else ""
    mothers = api("accounts" + archived)
    groups = api(GROUP + archived)
    children = api(CHILD + "/memberships" + archived)
    keys = {a["id"]: a["loginEmail"] for a in mothers}

    def match(addr):
        return not email or addr.casefold() == email.casefold()

    return {
        "mothers": [
            fields(a, "id loginEmail archivedAt archiveReason status subscriptionPlan subscriptionStatus subscriptionExpiresAt lastLoginAt hasToken health")
            for a in mothers
            if match(a["loginEmail"])
        ],
        "groups": [
            dict(
                fields(g, "id status memberCount childCount pendingChildCount childEmails pendingInviteCount availableSlots lastSyncedAt"),
                mother=keys.get(g["accountId"], ""),
            )
            for g in groups
            if match(keys.get(g["accountId"], ""))
        ],
        "children": [
            dict(
                fields(c, "id loginEmail archivedAt archiveReason banned isMother joinState oauthState hasToken hasPassword health autoCheckAt autoCheckNote"),
                groups=[
                    dict(id=m["familyGroup"]["id"], status=m["status"])
                    for m in c.get("memberships", [])
                ],
            )
            for c in children
            if match(c["loginEmail"])
        ],
        "tasks": [fields(t, TASK_FIELDS) for t in api("tasks?pageSize=5").get("items", [])]
        if not email and recent
        else [],
    }


def resolve_group_for_member(email, wanted_status):
    children = api(CHILD + "/memberships")
    matches = [c for c in children if str(c.get("loginEmail", "")).casefold() == email.casefold()]
    group_ids = []
    if len(matches) == 1:
        group_ids = [
            m["familyGroup"]["id"]
            for m in matches[0].get("memberships", [])
            if m.get("status") == wanted_status and m.get("familyGroup", {}).get("id")
        ]
    if len(group_ids) == 1:
        return ident(group_ids[0])
    found = []
    for g in api(GROUP):
        gid = ident(g["id"])
        for m in api(f"{GROUP}/{gid}/members"):
            if str(m.get("email", "")).casefold() == email.casefold() and m.get("status") == wanted_status:
                found.append(gid)
    if len(found) == 1:
        return found[0]
    if not found:
        raise SystemExit(f"未找到该成员的 {wanted_status} 家庭组关系，请核对状态或显式传入 --group")
    raise SystemExit(f"该成员存在多个 {wanted_status} 家庭组关系，请显式传入 --group")


def poll_task(tid, wait_sec, include_created=False):
    end = time.monotonic() + max(0, wait_sec)
    while True:
        task = fields(api("tasks/" + tid), TASK_FIELDS + (" createdAt" if include_created else ""))
        if task["status"] not in ACTIVE_TASK_STATES or time.monotonic() >= end:
            return task
        time.sleep(min(4, max(0, end - time.monotonic())))


def submit_and_poll(path, body, wait_sec, method="POST"):
    result = api(path, body, method=method)
    if isinstance(result, dict) and result.get("taskId"):
        tid = ident(result["taskId"])
        emit({"submitted": tid})
        task = poll_task(tid, wait_sec)
        emit(task)
        return task
    if isinstance(result, dict) and result.get("taskIds"):
        emit(fields(result, "groupsSynced taskIds"))
        if wait_sec > 0:
            emit(poll_many(result["taskIds"], time.monotonic() + wait_sec))
        return
    if isinstance(result, dict) and result.get("id") and result.get("status"):
        return emit(fields(result, TASK_FIELDS))
    return emit({
        "ok": True,
        "groupsSynced": result.get("groupsSynced") if isinstance(result, dict) else None,
        "queued": result.get("queued") if isinstance(result, dict) else None,
        "verify": "请复查状态，勿重复提交",
    })


def join_with_rt(path, body, child, group_id, wait, no_sms_unlock=False):
    task = submit_and_poll(path, body, wait)
    if not task or task["status"] != "SUCCESS":
        return emit({"rt": "未提交，先跟踪原入组任务并确认 ACTIVE"})

    def current():
        return exact(api(CHILD + "/memberships"), "id", child["id"], "子号 ID")

    row = current()
    memberships = row.get("memberships", [])
    if (len(memberships) != 1 or memberships[0]["status"] != "ACTIVE"
            or memberships[0]["familyGroup"]["id"] != group_id
            or row["loginEmail"].casefold() != child["loginEmail"].casefold()
            or row.get("isMother") or row.get("banned")):
        return emit({"rt": "未提交，请核对子号身份与目标组 ACTIVE 关系"})
    if row["hasToken"]:
        return emit({"rt": "已有 RT", "hasToken": True, "health": row.get("health")})
    if row.get("oauthState") or not row.get("hasPassword"):
        return emit({"rt": "未重复提交，请核对授权状态与登录方式",
                     **fields(row, "oauthState hasPassword")})
    emit({"authorize": row["loginEmail"], "group": group_id})
    submit_and_poll(f"{CHILD}/{ident(row['id'])}/oauth", {"disableSmsUnlock": no_sms_unlock}, wait)
    emit(fields(current(), "loginEmail hasToken oauthState banned"))


def handle_consent(email, args):
    child = exact(api(CHILD + "/memberships"), "loginEmail", email, "子号邮箱")
    if child.get("banned"):
        raise SystemExit("子号已停用")
    cid = ident(child["id"])

    if args.cancel:
        lid = ident(args.login_id)
        if not args.apply:
            return emit({"preview": "consent-cancel", "target": email, "loginId": lid})
        res = api(f"{CHILD}/{cid}/consent/adspower/{lid}", method="DELETE")
        return emit(fields(res, "status error"))

    if args.login_id:
        lid = ident(args.login_id)
    else:
        if not args.apply:
            return emit({"preview": "consent-start", "target": email, "hasToken": child.get("hasToken")})
        res = api(f"{CHILD}/{cid}/consent/adspower", body={})
        lid = ident(res.get("loginId", ""))
        emit({"started": True, "target": email, "loginId": lid})

    end = time.monotonic() + max(0, args.wait)
    while True:
        st = api(f"{CHILD}/{cid}/consent/adspower/{lid}")
        out = fields(st, "status stage remainingSeconds error")
        out["loginId"] = lid
        if out.get("status") != "pending" or time.monotonic() >= end:
            return emit(out)
        time.sleep(4)


def export_files(args):
    if not args.out_dir.strip():
        raise SystemExit("请指定有效的导出目录")
    if args.target not in (*EXPORTS, "all"):
        raise SystemExit("请选择 child-rt / mothers / archived / all")
    kinds = list(EXPORTS) if args.target == "all" else [args.target]
    query = urlencode({"scope": args.scope, "format": args.format})
    stamp = datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d_%H%M")
    directory = Path(args.out_dir).expanduser().absolute()
    manifest = {}
    if not args.stdout and MANIFEST.exists():
        manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
        if not isinstance(manifest, dict):
            raise SystemExit("导出清单格式错误，请核对 export-manifest.json")
    output = {}
    for kind in kinds:
        result = api(f"family-ops/export/{kind}?{query}")
        data = result["textReport"] if kind == "archived" else result["items"]
        if args.stdout:
            output[kind] = data
            continue
        if not isinstance(data, str if kind == "archived" else list):
            raise SystemExit("导出响应格式错误，未删除上次文件")
        content = data if kind == "archived" else json.dumps(data, ensure_ascii=False, indent=2)
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        prefix, ext = EXPORTS[kind]
        base = f"{prefix}-{stamp}"
        path = directory / f"{base}.{ext}"
        # macOS TCC: only touch exact paths, never enumerate the output directory.
        # Validate any previous manifest entry first, write replacement & manifest durably, THEN remove old file.
        old = manifest.get(kind)
        if old and not args.keep_old:
            expected = rf"{prefix}-\d{{4}}-\d{{2}}-\d{{2}}_\d{{4}}(?:-\d+)?\.{ext}"
            if not Path(old).is_absolute() or not re.fullmatch(expected, Path(old).name):
                raise SystemExit(f"{kind} 导出清单路径异常，未删除文件")
        # Preserve untracked files, existing old file during write, and --keep-old exports within the same minute.
        number = 1
        while os.path.lexists(path):
            number += 1
            path = directory / f"{base}-{number}.{ext}"
        new_written = write_secret_file(path, content)
        manifest[kind] = new_written
        write_secret_file(MANIFEST, json.dumps(manifest, ensure_ascii=False, indent=2))
        if old and not args.keep_old and Path(old) != Path(new_written) and os.path.lexists(old):
            os.unlink(old)
        emit({"kind": kind, "path": manifest[kind], "meta": result.get("meta") or
              fields(result, "motherCount childCount")})
    if args.stdout:
        value = output if args.target == "all" else output[args.target]
        print(value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, indent=2))


def browser(args):
    action = next((name for name in ("open", "status", "totp", "oauth", "finish")
                   if getattr(args, name)), None)
    if args.new_totp is not None:
        if action not in (None, "totp"):
            raise SystemExit("--new-totp 只能单独使用或配合 --totp")
        action = "totp"
    if (args.url and not args.open) or (args.sync and not args.finish):
        raise SystemExit("--url 需要 --open，--sync 需要 --finish")
    action = action or "status"
    email = args.target.strip().lower()
    if email and preview_email(email) != email:
        raise SystemExit("请指定完整账号邮箱")
    if not email and action != "status":
        raise SystemExit("请指定窗口账号邮箱")
    if args.dry_run:
        return emit({"preview": action, "email": email, "updateTotp": args.new_totp is not None,
                     "triggerSync": args.sync})
    path = "family-ops/manual-window/" + action
    if action == "status":
        result = api(path + ("?" + urlencode({"email": email}) if email else ""))
    else:
        body = {"email": email}
        if args.url:
            body["url"] = args.url
        if args.new_totp is not None:
            secret = sys.stdin.read().strip() if args.new_totp == "-" else args.new_totp.strip()
            if not secret:
                raise SystemExit("缺少新 TOTP 密钥")
            body["newTotpSecret"] = secret
        if args.oauth:
            body["waitMs"] = max(0, min(args.wait, 120)) * 1000
        if args.finish:
            body["triggerSync"] = args.sync
        result = api(path, body)
    emit(result)


def poll_many(ids, deadline):
    tasks = {}
    pending = list(dict.fromkeys(ids))
    while pending:
        for tid in pending:
            tasks[tid] = poll_task(ident(tid), 0)
        pending = [tid for tid in pending if tasks[tid]["status"] in ACTIVE_TASK_STATES]
        remaining = deadline - time.monotonic()
        if not pending or remaining <= 0:
            break
        time.sleep(min(4, remaining))
    return list(tasks.values())


def credential_lines(source):
    lines = [s.strip() for s in source if s.strip() and not s.lstrip().startswith("#")]
    if not lines:
        raise SystemExit("请提供至少一行账号")
    return lines


def preview_email(line):
    first = re.split(r"-{3,}|—{2,}|[|:\s]", line.strip(), maxsplit=1)[0]
    return first.lower() if re.fullmatch(r"[^@/]+@[^@/]+", first) else None


def import_options(args):
    return {"overwriteExisting": args.overwrite, "unarchiveExisting": args.unarchive,
            "disableSmsUnlock": args.no_sms_unlock}


def handle_import(args):
    mother = args.action.endswith("mother")
    if args.action == "onboard-child" and args.group:
        ident(args.group)
    if args.action == "onboard-child" and args.target:
        addresses = email_list(args.target)
        if len(addresses) != 1:
            raise SystemExit("请指定一个已有子号邮箱")
        return onboard_children(args, addresses, existing=True)
    lines = credential_lines(sys.stdin)
    options = import_options(args)
    if mother:
        options["setupFamily"] = not args.skip_setup
    if not args.apply:
        addresses = [preview_email(line) for line in lines]
        emit({"preview": args.action, "count": len(lines), "emails": addresses, **options})
        if args.action == "onboard-child" and any(addresses):
            onboard_children(args, [email for email in addresses if email])
        return
    path = "accounts/bulk-import" if mother else CHILD + "/import"
    result = api(path, {"lines": lines, **options})
    report = fields(result, "total created skipped errorCount")
    report["updated"] = result.get("updated", 0)
    for key in ("createdEmails", "updatedEmails", "skippedEmails", "existingDetails", "errors"):
        report[key] = result.get(key) or []
    emit(report)
    changed = list(dict.fromkeys(e.lower() for e in report["createdEmails"] + report["updatedEmails"]))
    if not changed:
        return
    if args.action == "onboard-child":
        onboard_children(args, changed)
    elif args.action == "onboard-mother" and args.wait > 0:
        deadline = time.monotonic() + args.wait
        ids = []
        missing = []
        if not args.skip_setup:
            for email in report["createdEmails"] + report["updatedEmails"]:
                query = urlencode({"type": "SYNC_FAMILY_GROUP", "search": email, "pageSize": 20})
                tasks = api("tasks?" + query)["items"]
                latest = next((t for t in tasks if t["type"] == "SYNC_FAMILY_GROUP" and
                               (t.get("account") or {}).get("loginEmail", "").lower() == email.lower()), None)
                if latest:
                    ids.append(latest["id"])
                else:
                    missing.append(email)
        completed = poll_many(ids, deadline)
        mothers = [fields(m, "id loginEmail archivedAt status hasToken health")
                   for m in api("accounts?includeArchived=true") if m["loginEmail"].lower() in changed]
        emit({"tasks": completed, "missingSync": missing, "mothers": mothers})


def expired(row):
    if row.get("subscriptionStatus") in ("EXPIRED", "SUSPENDED"):
        return True
    date = row.get("subscriptionExpiresAt")
    return bool(date and datetime.fromisoformat(date.replace("Z", "+00:00")).timestamp() <= time.time())


def ready_child(row):
    return not (row.get("archivedAt") or row.get("banned") or row.get("isMother")
                or row.get("oauthState") == "授权中"
                or row.get("memberships") or row.get("groups") or row.get("joinState")
                or row.get("hasPassword") is False or (row.get("health") or {}).get("blocked"))


def onboard_children(args, emails, existing=False):
    rows = api(CHILD + "/memberships?includeArchived=true")
    by_email = {row["loginEmail"].lower(): row for row in rows}
    ready, skipped = [], []
    for email in dict.fromkeys(emails):
        row = by_email.get(email)
        conflict = row and (not args.overwrite or (row.get("archivedAt") and not args.unarchive))
        if not existing and not args.apply and conflict:
            skipped.append({"email": email, "conflict": True, "archived": bool(row.get("archivedAt")),
                            **fields(row, "archiveReason hasToken health")})
            continue
        if row and not args.apply and not existing:
            row = dict(row, archivedAt=None, hasPassword=True)
        if row is None and not existing and not args.apply:
            row = {"loginEmail": email}
        if not row or not ready_child(row):
            skipped.append({"email": email, "reason": "未找到或不满足入组条件",
                            **fields(row or {}, "archivedAt archiveReason banned isMother joinState health")})
            continue
        ready.append(row)
    choices = api(CHILD + "/mother-options") if ready else []
    if args.group and ready:
        choices = [exact(choices, "groupId", ident(args.group), "可选组 ID")]
    else:
        choices = [g for g in choices if "ultra" in (g.get("paidTier") or "").lower()
                   and g.get("agStatus") == "OK" and not expired(g)]
    assignments = []
    for row in ready:
        group = min((g for g in choices if g["availableSlots"] > 0),
                    key=lambda g: (g["activeChildCount"], -g["availableSlots"]), default=None)
        if not group:
            skipped.append({"email": row["loginEmail"], "reason": "目标组或实测 Ultra 组无可用席位"})
            continue
        assignments.append({"email": row["loginEmail"], "childId": row.get("id"),
                            **fields(group, "groupId accountEmail paidTier agStatus")})
        group["activeChildCount"] += 1
        group["availableSlots"] -= 1
    emit({"dryRun": not args.apply, "assignments": assignments, "skipped": skipped,
          "skipRtCapture": args.skip_rt, "disableSmsUnlock": args.no_sms_unlock})
    if not args.apply:
        return
    ids = []
    for item in assignments:
        body = {"groupId": ident(item["groupId"]), "skipRtCapture": args.skip_rt,
                "disableSmsUnlock": args.no_sms_unlock}
        result = api(f"{CHILD}/{ident(item['childId'])}/join", body)
        ids.append(result["taskId"])
        emit({"submitted": result["taskId"], "email": item["email"]})
    if ids and args.wait > 0:
        tasks = poll_many(ids, time.monotonic() + args.wait)
        selected = {item["childId"] for item in assignments}
        emit({"tasks": tasks, "children": [row for row in snapshot(recent=False)["children"]
                                           if row["id"] in selected]})


def pair(args):
    mother = args.mother.strip()
    if not mother:
        raise SystemExit("请传入 --mother 邮箱或凭据行")
    if args.target:
        raise SystemExit("请使用 --child 或从标准输入指定子号")
    if mother == "-":
        supplied = credential_lines(sys.stdin)
        mother, lines = supplied[0], supplied[1:]
        if args.child and lines:
            raise SystemExit("请使用 --child 或标准输入其中一种方式指定子号")
        lines = credential_lines([args.child] if args.child else lines)
    else:
        lines = credential_lines([args.child] if args.child else sys.stdin)
    key = "motherEmail" if preview_email(mother) == mother.lower() else "motherLine"
    body = {key: mother, "childLines": lines, "dryRun": not args.apply, **import_options(args)}
    result = api("family-ops/pair", body)
    emit(result)
    if not (args.apply and args.wait > 0 and result.get("taskId")):
        return
    deadline = time.monotonic() + args.wait
    parent = poll_task(ident(result["taskId"]), args.wait, include_created=True)
    emit(parent)
    wanted = {c["loginEmail"].lower() for c in result["children"]}
    found = {}
    # Worker dispatches ACCEPT_INVITE before marking the parent successful.
    # Bound matches by the server's creation time, group, mother and child.
    while True:
        page = 1
        while True:
            batch = api("tasks?pageSize=20" + (f"&page={page}" if page > 1 else ""))
            for task in batch["items"]:
                if task["type"] != "ACCEPT_INVITE":
                    continue
                if parent.get("createdAt") and task["createdAt"] < parent["createdAt"]:
                    continue
                group = (task.get("familyGroup") or {}).get("id") or task.get("familyGroupId")
                owner = (task.get("account") or {}).get("id") or task.get("accountId")
                if group != result["familyGroupId"] or (owner and owner != result["motherId"]):
                    continue
                payload = task.get("payload") or {}
                if isinstance(payload, str):
                    payload = json.loads(payload)
                email = (payload.get("email") or payload.get("childEmail") or "").lower()
                if email in wanted:
                    found.setdefault(email, task["id"])
            if (len(found) == len(wanted) or page * 20 >= batch.get("total", 0)
                    or not batch["items"] or time.monotonic() >= deadline
                    or (parent.get("createdAt") and batch["items"][-1]["createdAt"] < parent["createdAt"])):
                break
            page += 1
        if len(found) == len(wanted) or parent["status"] != "SUCCESS" or time.monotonic() >= deadline:
            break
        time.sleep(min(2, max(0, deadline - time.monotonic())))
    emit({"acceptTaskIds": found, "missingAccept": sorted(wanted - found.keys())})
    tasks = poll_many(found.values(), deadline)
    child_ids = {child["id"] for child in result["children"]}
    while True:
        state = snapshot(include_archived=True, recent=False)
        mothers = [m for m in state["mothers"] if m["id"] == result["motherId"]]
        groups = [g for g in state["groups"] if g["id"] == result["familyGroupId"]]
        children = [c for c in state["children"] if c["id"] in child_ids]
        checking = any(c["hasToken"] and (c["autoCheckAt"] or c["autoCheckNote"] == "检测中"
                                          or not c["health"]) for c in children)
        checking |= any(m["hasToken"] and not m["health"] for m in mothers)
        if not checking or time.monotonic() >= deadline or parent["status"] != "SUCCESS":
            break
        time.sleep(min(4, max(0, deadline - time.monotonic())))
    emit({"acceptTasks": tasks, "mothers": mothers, "groups": groups, "children": children,
          "healthPending": checking})


def audit(args):
    if args.target:
        raise SystemExit("audit 按 --mothers / --children 选择范围，不支持指定邮箱")
    mothers = args.mothers or not args.children
    children = bool(args.children or not args.mothers)
    probes = {}
    if args.probe:
        if mothers:
            probes["accounts/batch-check-health"] = {"confirmGeneration": True}
        if children:
            probes[CHILD + "/batch-check-verification"] = {
                "confirmGeneration": True, "onlyInGroup": args.only_in_group}
        if args.apply:
            for path, body in probes.items():
                emit({"probe": path, "result": api(path, body)})
        else:
            emit({"previewProbes": probes})
    query = "?includeArchived=true" if args.include_archived else ""
    summary = {"REAUTH": [], "VERIFY": [], "DISABLED": []}

    def issues(role, row):
        h = row.get("health") or {}
        states = {h.get("google"), h.get("antigravity"), row.get("status")}
        if row.get("banned"):
            states.add("DISABLED")
        for label in ("REAUTH", "VERIFY", "DISABLED"):
            if label in states:
                summary[label].append({"role": role, "email": row["loginEmail"],
                                       "archived": bool(row.get("archivedAt"))})

    if mothers:
        groups = {}
        for group in api(GROUP + query):
            if (group.get("childCount") or group.get("pendingChildCount") or group.get("childEmails")):
                groups.setdefault(group["accountId"], []).append(
                    fields(group, "id childCount pendingChildCount childEmails"))
        rows = api("accounts" + query)
        summary.update(motherCount=len(rows), realUltra=[], freeWithChildren=[])
        for row in rows:
            issues("mother", row)
            health = row.get("health") or {}
            tier = health.get("paidTier") or ""
            if expired(row) or tier == "free-tier" or (not tier and "free" in (row.get("subscriptionPlan") or "").lower()):
                if row["id"] in groups:
                    summary["freeWithChildren"].append({
                        **fields(row, "loginEmail archivedAt subscriptionStatus subscriptionExpiresAt"),
                        "paidTier": tier, "groups": groups[row["id"]]})
            elif ("ultra" in tier.lower() and health.get("antigravity") == "OK"
                  and health.get("google") == "OK" and not health.get("blocked")
                  and row.get("status") != "DISABLED" and not row.get("archivedAt")):
                summary["realUltra"].append(row["loginEmail"])
    if children:
        rows = api(CHILD + "/memberships" + query)
        summary.update(childCount=len(rows), standby=[])
        for row in rows:
            issues("child", row)
            if ready_child(row):
                summary["standby"].append(row["loginEmail"])
    emit(summary)


def email_list(target):
    emails = [e.strip().lower() for e in target.split(",")]
    if not all(e and preview_email(e) == e for e in emails):
        raise SystemExit("请指定完整邮箱，多个邮箱以逗号分隔")
    return list(dict.fromkeys(emails))


def evict(args):
    body = {"dryRun": not args.apply}
    if (args.target and not args.target.strip()) or (args.group and not args.group.strip()):
        raise SystemExit("清退目标不能为空")
    if args.target and args.group:
        raise SystemExit("请只指定邮箱或 --group 其中一项")
    if args.force_paid and not args.unmanaged:
        if not (args.target and args.target.strip()) and not (args.group and args.group.strip()):
            raise SystemExit("--force-paid 必须显式指定母号邮箱或 --group 组 ID")
        body["forcePaidEvict"] = True
    if args.group:
        body["groupIds"] = [ident(g.strip()) for g in args.group.split(",")]
    if args.target:
        emails = email_list(args.target)
        if args.unmanaged:
            groups = api(GROUP)
            body["groupIds"] = [g["id"] for g in groups
                                if (g.get("account") or {}).get("loginEmail", "").lower() in emails]
            if not body["groupIds"]:
                raise SystemExit("未找到对应家庭组")
        else:
            body["motherEmails"] = emails
    path = "evict-unmanaged" if args.unmanaged else "evict-free"
    result = api("family-ops/" + path, body)
    emit({"motherArchived": False, "note": "母号保留在未归档列表，不归档！", **result})
    if args.apply and args.wait > 0 and result.get("taskIds"):
        emit(poll_many(result["taskIds"], time.monotonic() + args.wait))


def archive(args):
    if bool(args.mothers) == bool(args.children):
        raise SystemExit("请选择 --mothers 或 --children")
    if bool(args.target) == bool(args.match):
        raise SystemExit("请指定邮箱列表或 --match 其中一项")
    undo = args.action == "unarchive"
    if args.evict and (undo or args.mothers):
        raise SystemExit("--evict 只适用于归档子号")
    base = "accounts" if args.mothers else CHILD
    body = {"dryRun": not args.apply}
    if args.target:
        body["emails"] = email_list(args.target)
    elif undo:
        # The unarchive API only accepts explicit selectors.
        path = "accounts" if args.mothers else CHILD + "/memberships"
        body["ids"] = [row["id"] for row in api(path + "?includeArchived=true")
                       if row.get("archivedAt") and row.get("archiveReason") == ARCHIVE_REASONS[args.match]]
    elif args.mothers and args.match in ("phone-after-totp", "reauth-failed"):
        # These two predicates are native only to the child archive API.
        if args.match == "phone-after-totp":
            matches = api("accounts/archive", {"dryRun": True, "match": "verify-stuck"})["targets"]
            body["ids"] = [m["id"] for m in matches if re.search(
                r"phone verification|PHONE_CHALLENGE|短信", m.get("note") or "", re.I)]
        else:
            body["ids"] = []
            for m in api("accounts"):
                if (m.get("health") or {}).get("google") != "REAUTH":
                    continue
                tasks = api("tasks?" + urlencode({"search": m["loginEmail"], "pageSize": 20}))["items"]
                last = next(
                    (
                        t for t in tasks
                        if (t.get("account") or {}).get("id") == m["id"]
                        and t.get("type") in ("OAUTH_AUTHORIZE", "SYNC_FAMILY_GROUP")
                    ),
                    None,
                )
                if last and last["status"] in ("MANUAL_REVIEW", "FAILED_FINAL"):
                    body["ids"].append(m["id"])
        body["reason"] = ARCHIVE_REASONS[args.match]
    else:
        body["match"] = args.match
    if not undo:
        # Server-side match rules infer their own reason even when one is supplied.
        # Resolve IDs first so a user-specified structured reason takes precedence.
        if args.reason and "match" in body:
            matched = api(base + "/archive", {"match": body.pop("match"), "dryRun": True})
            body["ids"] = [row["id"] for row in matched["targets"]]
        if args.reason:
            body["reason"] = args.reason
        if args.note:
            body["note"] = args.note
    result = api(base + "/" + args.action, body)
    emit(result)
    if args.evict:
        for row in result.get("archived" if args.apply else "targets", []):
            for membership in row.get("activeMemberships", []):
                gid = ident(membership["groupId"])
                if row["email"].lower() == membership["motherEmail"].lower():
                    continue
                if args.apply:
                    submit_and_poll(f"{GROUP}/{gid}/remove-member", {"memberEmail": row["email"]}, args.wait)
                else:
                    emit({"preview": "remove-member", "group": gid, "email": row["email"]})


def parse_args(argv=None):
    p = argparse.ArgumentParser(allow_abbrev=False, description="Local GFA console helper (127.0.0.1:3001)")
    p.add_argument(
        "action",
        choices=[
            "health", "runtime", "batch", "batch-status", "batch-control",
            "onboard-mother", "onboard-child", "pair", "audit", "evict-free",
            "archive", "unarchive", "browser", "export",
            "login",
            "status",
            "members",
            "tasks",
            "task",
            "retry-task",
            "cancel-task",
            "import-mother",
            "import-child",
            "sync-mother",
            "confirm-login",
            "mother-oauth",
            "mother-check",
            "sync",
            "join",
            "accept-invite",
            "leave",
            "cancel-invite",
            "replace",
            "migrate",
            "phone-verify",
            "check-verify",
            "sms-unlock",
            "sms-codes",
            "rt",
            "export-rt",
            "authorize",
            "extract-token",
            "consent",
        ],
    )
    p.add_argument("target", nargs="?", default="")
    p.add_argument("--revision", default="")
    p.add_argument("--children", nargs="?", const=True, default="", help="选择子号，batch 时传入 ID 列表")
    p.add_argument("--mothers", action="store_true")
    p.add_argument("--mother", default="", help="母号邮箱或凭据，传 - 从标准输入首行读取")
    p.add_argument("--child", default="")
    p.add_argument("--match", choices=ARCHIVE_REASONS)
    p.add_argument("--reason")
    p.add_argument("--note")
    for flag in ("overwrite", "unarchive", "no-sms-unlock", "include-archived", "probe",
                 "only-in-group", "unmanaged", "force-paid", "evict", "sync", "keep-old"):
        p.add_argument("--" + flag, action="store_true")
    browser = p.add_mutually_exclusive_group()
    for flag in ("open", "status", "totp", "oauth", "finish"):
        browser.add_argument("--" + flag, action="store_true")
    p.add_argument("--new-totp", help="密钥，传 - 从标准输入读取")
    p.add_argument("--url")
    p.add_argument("--out-dir", default=str(Path.home() / "Downloads"))
    p.add_argument("--scope", choices=("in_group", "ultra_ready", "all_unarchived"), default="in_group")
    p.add_argument("--format", choices=("rt_only", "with_meta"), default="rt_only")
    p.add_argument("--group", default="")
    p.add_argument("--new", dest="new_email", default="")
    p.add_argument("--codes", default="")
    p.add_argument("--add", default="")
    mode = p.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true")
    mode.add_argument("--dry-run", action="store_true", help="browser 显式动作仅预览")
    p.add_argument("--skip-setup", action="store_true", help="import-mother 仅录入，不建组或开启共享")
    p.add_argument("--skip-rt", action="store_true", help="join / accept-invite / onboard-child 跳过同窗授权，migrate 跳过补授权")
    p.add_argument("--save", action="store_true")
    p.add_argument("--stdout", action="store_true")
    p.add_argument("--wait", type=int, default=0)
    p.add_argument("--limit", type=int, default=10)
    p.add_argument("--out", default=str(DEFAULT_RT_EXPORT))
    p.add_argument("--login-id", default="")
    p.add_argument("--cancel", action="store_true")
    args = p.parse_intermixed_args(argv)
    if (args.child or args.mother) and args.action != "pair":
        p.error("--mother / --child 只用于 pair，其他命令使用目标邮箱")
    if args.match and args.action not in ("archive", "unarchive"):
        p.error("--match 只用于 archive / unarchive")
    if args.action == "batch":
        if args.children is True:
            p.error("batch --children 需要子号 ID 列表")
    elif args.children and args.children is not True:
        # --children EMAIL and EMAIL --children are equivalent outside batch.
        if args.target or args.action not in ("archive", "unarchive"):
            p.error("--children 仅在 batch 中接受 ID 列表")
        args.target, args.children = args.children, True
    if (args.children or args.mothers) and args.action not in ("batch", "audit", "archive", "unarchive"):
        p.error("--mothers / --children 不适用于此命令")
    if args.skip_setup and args.action not in ("import-mother", "onboard-mother"):
        p.error("--skip-setup 仅适用于 import-mother / onboard-mother")
    if args.action == "evict-free" and (args.probe or args.only_in_group or args.include_archived
                                       or args.evict or args.reason or args.note):
        p.error("evict-free 仅按目标邮箱、--group 或 --unmanaged 选择清退范围")
    if args.dry_run and args.action != "browser":
        p.error("--dry-run 仅用于 browser，其他写操作请省略 --apply 预览")
    return args


def main(argv=None):
    args = parse_args(argv)
    op = args.action
    email = args.target.strip().lower()

    if op.startswith(("import-", "onboard-")):
        return handle_import(args)
    if op == "pair":
        return pair(args)
    if op == "audit":
        return audit(args)
    if op == "evict-free":
        return evict(args)
    if op in ("archive", "unarchive"):
        return archive(args)
    if op == "browser":
        return browser(args)
    if op == "export":
        return export_files(args)
    if op == "runtime": return emit(api("tasks/runtime"))
    if op == "health":
        res = _raw_request(ROOT_URL + "health")
        return emit(fields(res, "service status timestamp"))

    if op == "login":
        if not email:
            raise SystemExit("请提供管理员邮箱")
        password = sys.stdin.read().rstrip("\r\n")
        if not password:
            raise SystemExit("标准输入未提供管理员密码")
        result = api("auth/login", {"email": email, "password": password}, auth=False)
        token = str(result.get("accessToken", "")).strip()
        if not token:
            raise SystemExit("登录响应缺少 accessToken")
        write_secret_file(SESSION, token)
        if args.save:
            write_secret_file(CREDS, json.dumps({"email": email, "password": password}, ensure_ascii=False))
        return emit({"login": "ok", "autoReloginSaved": bool(args.save)})

    if op == "batch":
        child_action = email in ("join", "migrate")
        if child_action:
            ids = [ident(i.strip()) for i in args.children.split(",")]
            if not 1 <= len(ids) <= 100 or len(set(ids)) != len(ids):
                raise SystemExit("选择 1 至 100 个不同的子号 ID")
            body = {"action":email, "groupId":",".join(ident(i.strip()) for i in args.group.split(",")), "ids":ids}
        else:
            if email not in ("sync","leave","revoke") or not args.group or args.children:
                raise SystemExit("使用 batch sync|leave|revoke --group 组ID,组ID 或 batch join|migrate --group 目标组ID --children 子号ID,子号ID")
            body = {"action":email, "groupIds":[ident(g.strip()) for g in args.group.split(",")]}
        if args.apply:
            if not re.fullmatch("[a-f0-9]{64}",args.revision):
                raise SystemExit("请先预览并传入 --revision")
            body["revision"] = args.revision
        result = api(CHILD+"/batch-family" if child_action else "tasks/batch",body)
        if args.apply:
            return emit(fields(result,"batchId total failed"))
        if child_action:
            return emit({"revision":result["revision"], "mother":result["mother"],
                "children":[fields(c,"id loginEmail motherGroupId groupId oldMother mother") for c in result["children"]]})
        return emit({"revision":result["revision"], "skipped":result["skipped"],
            "targets":[fields(t,"mother email plan") for t in result["targets"]]})
    if op == "batch-status":
        bid = ident(args.target)
        items = api("tasks?grouped=1&search="+bid)["items"]
        return emit([fields(t,TASK_FIELDS) for t in items if t.get("batchId")==bid])
    if op == "batch-control":
        bid = ident(args.group)
        if email not in ("pause","resume","cancel","retry"):
            raise SystemExit("请选择 pause/resume/cancel/retry")
        if not args.apply: return emit({"action":email,"batchId":bid})
        return emit(fields(api("tasks/batch/"+bid,{"action":email}),"changed failed"))

    if op == "status":
        return emit(snapshot(email))

    if op == "tasks":
        limit = max(1, min(args.limit, 50))
        items = api(f"tasks?pageSize={limit}").get("items", [])
        return emit([fields(t, TASK_FIELDS) for t in items])

    if op == "task":
        tid = ident(args.target)
        return emit(poll_task(tid, args.wait))

    if op in ("retry-task", "cancel-task"):
        tid = ident(args.target)
        if not args.apply:
            return emit({"preview": op, "taskId": tid})
        sub = "retry" if op == "retry-task" else "cancel"
        return submit_and_poll(f"tasks/{tid}/{sub}", {}, args.wait)

    if op == "rt":
        children = api(CHILD + "/memberships")
        if email:
            child = exact(children, "loginEmail", email, "子号邮箱")
            out = fields(child, "loginEmail hasToken oauthState banned")
            if child.get("hasToken"):
                tok = api(f"{CHILD}/{ident(child['id'])}/token")
                out["refreshToken"] = tok.get("refreshToken")
                out["motherEmail"] = tok.get("motherEmail")
            return emit(out)
        return emit([fields(c, "loginEmail hasToken oauthState banned") for c in children])

    if op == "export-rt":
        if email:
            child = exact(api(CHILD + "/memberships"), "loginEmail", email, "子号邮箱")
            res = api(f"{CHILD}/{ident(child['id'])}/token")
            rt = (res.get("refreshToken") or "").strip()
            if not rt:
                raise SystemExit("该子号还没有保存 RT")
            lines = [f"{res.get('email', email)}----{rt}"]
        else:
            rows = api(f"{CHILD}/export-tokens")
            lines = [f"{r['email']}----{token}" for r in rows
                     if r.get("email") and (token := r.get("refresh_token") or r.get("rt"))]
            if not lines:
                raise SystemExit("当前没有可导出的 RT")
        if args.stdout:
            print("\n".join(lines), flush=True)
            return
        out_path = write_secret_file(args.out, "\n".join(lines) + "\n")
        return emit({"exported": len(lines), "path": out_path})

    if op == "consent":
        return handle_consent(email, args)

    if op == "sms-codes":
        if args.add:
            codes = [c.strip() for c in re.split(r"[\s,]+", args.add) if c.strip()]
            if not codes:
                raise SystemExit("未提供有效解锁码")
            if not args.apply:
                return emit({"preview": "sms-codes-add", "count": len(codes)})
            res = api(f"{CHILD}/sms-unlock-codes", {"codes": codes})
            return emit(res)
        return emit(api(f"{CHILD}/sms-unlock-status"))

    if op == "check-verify":
        rows = api(CHILD + "/memberships")
        if email:
            rows = [exact(rows, "loginEmail", email, "子号邮箱")]
        return emit({"activeCheck": False, "history": [
            {"email": row["loginEmail"], "health": row.get("health")} for row in rows
        ]})

    if op == "sms-unlock":
        child = exact(api(CHILD + "/memberships"), "loginEmail", email, "子号邮箱")
        if child.get("banned"):
            raise SystemExit("子号已停用")
        cid = ident(child["id"])
        codes = [c.strip() for c in re.split(r"[\s,]+", args.codes) if c.strip()] if args.codes else None
        if not args.apply:
            return emit({"preview": op, "target": email, "providedCodes": len(codes) if codes else 0})
        body = {"ids": [cid]}
        if codes:
            body["smsUnlockCodes"] = codes
        return emit(api(f"{CHILD}/batch-sms-unlock", body))

    if op in ("sync-mother", "confirm-login", "mother-oauth", "mother-check"):
        mother = exact(api("accounts"), "loginEmail", email, "母号邮箱")
        mid = ident(mother["id"])
        if not args.apply:
            return emit({"preview": op, "mother": email, "accountId": mid, "hasToken": bool(mother.get("hasToken")), **({"setupFamily": True} if op == "sync-mother" else {})})
        if op == "mother-check":
            return emit(api(f"accounts/{mid}/check-health", {"confirmGeneration": True}))
        sub = {"sync-mother": "sync", "confirm-login": "confirm-login", "mother-oauth": "oauth"}[op]
        body = {"disableSmsUnlock": args.no_sms_unlock} if op != "confirm-login" else {}
        return submit_and_poll(f"accounts/{mid}/{sub}", body, args.wait)

    if op in ("phone-verify", "accept-invite", "extract-token", "authorize", "migrate"):
        child = exact(api(CHILD + "/memberships"), "loginEmail", email, "子号邮箱")
        if child.get("banned") and op != "extract-token":
            raise SystemExit("子号已停用")
        cid = ident(child["id"])
        body = {}
        if op == "authorize":
            if child.get("oauthState") == "授权中":
                raise SystemExit("授权任务已在执行")
            body = {"disableSmsUnlock": args.no_sms_unlock}
            path = f"{CHILD}/{cid}/oauth"
        elif op == "phone-verify":
            path = f"{CHILD}/{cid}/phone-verify"
        elif op == "accept-invite":
            body = {"disableSmsUnlock": args.no_sms_unlock, "skipRtCapture": args.skip_rt}
            path = f"{CHILD}/{cid}/accept-invite"
        elif op == "extract-token":
            path = f"{CHILD}/{cid}/extract-token"
        else:
            gid = ident(args.group.strip())
            exact(api(GROUP), "id", gid, "目标组 ID")
            path = f"{CHILD}/{cid}/migrate"
            body = {"newGroupId": gid, "disableSmsUnlock": args.no_sms_unlock, "skipRtCapture": args.skip_rt}
        if op == "migrate" and not args.skip_rt:
            if not args.apply:
                return emit({"preview": op, "target": email, "group": gid, "authorizeIfMissing": True})
            return join_with_rt(path, body, child, gid, args.wait or 300, args.no_sms_unlock)
        if not args.apply:
            return emit({"preview": op, "target": email, "group": args.group.strip()})
        return submit_and_poll(path, body, args.wait)

    group_id = args.group.strip()
    body = {}
    path = ""

    if op == "join":
        child = exact(api(CHILD + "/memberships"), "loginEmail", email, "子号邮箱")
        if child.get("banned"):
            raise SystemExit("子号已停用")
        if child.get("isMother") or child.get("memberships") or child.get("joinState"):
            raise SystemExit("母号身份、已有成员关系或进组任务待核对")
        group = exact(api(GROUP), "id", ident(group_id), "组 ID")
        if group.get("availableSlots", 0) <= 0:
            raise SystemExit("目标组无空位")
        path = f"{CHILD}/{ident(child['id'])}/join"
        body = {"groupId": ident(group["id"]), "disableSmsUnlock": args.no_sms_unlock,
                "skipRtCapture": args.skip_rt}
        if not args.skip_rt:
            if not args.apply:
                return emit({"preview": op, "target": email, "group": group_id, "authorizeIfMissing": True})
            return join_with_rt(path, body, child, group_id, args.wait or 300, args.no_sms_unlock)
    elif op == "replace":
        new_email = args.new_email.strip().lower()
        if not new_email or "@" not in new_email:
            raise SystemExit("请使用 --new 指定有效的新成员邮箱")
        if not group_id:
            group_id = resolve_group_for_member(email, "ACTIVE")
        group = exact(api(GROUP), "id", ident(group_id), "组 ID")
        if not group.get("lastSyncedAt"):
            raise SystemExit("目标家庭组尚未同步，请先执行 sync --group <组ID> --apply")
        members = api(f"{GROUP}/{ident(group['id'])}/members")
        old_member = exact(members, "email", email, "旧成员邮箱")
        if old_member.get("status") != "ACTIVE":
            raise SystemExit(f"旧成员当前状态为 {old_member.get('status')}，无法替换")
        mother_email = exact(api("accounts"), "id", group["accountId"], "母号")["loginEmail"].lower()
        if email == mother_email:
            raise SystemExit("不能替换家庭组管理员（母号）")
        path = f"{GROUP}/{ident(group['id'])}/replace-member"
        body = {"targetMemberEmail": old_member["email"], "newUserEmail": new_email}
        if not args.apply:
            return emit({"preview": op, "old": email, "new": new_email, "group": group["id"]})
        return submit_and_poll(path, body, args.wait)
    elif op in ("members", "leave", "cancel-invite", "sync"):
        if op in ("leave", "cancel-invite") and not group_id:
            wanted = "ACTIVE" if op == "leave" else "PENDING"
            group_id = resolve_group_for_member(email, wanted)
        # Explicit roster operations may target a previously archived manager.
        archived = "?includeArchived=true" if args.group and op != "sync" else ""
        group = exact(api(GROUP + archived), "id", ident(group_id), "组 ID")
        root = f"{GROUP}/{ident(group['id'])}"
        if op == "sync":
            path = f"{root}/sync"
            body = {"disableSmsUnlock": args.no_sms_unlock}
        else:
            members = api(f"{root}/members")
            if op == "members":
                return emit([fields(m, "email status") for m in members])
            member = exact(members, "email", email, "成员邮箱")
            expected_status = "ACTIVE" if op == "leave" else "PENDING"
            if member.get("status") != expected_status:
                raise SystemExit(f"成员当前状态为 {member.get('status')}，与操作要求 {expected_status} 不符")
            mother_email = exact(api("accounts" + archived), "id", group["accountId"], "母号")["loginEmail"].lower()
            if email == mother_email:
                raise SystemExit("不能移除家庭组管理员（母号）")
            path = f"{root}/remove-member"
            body = {"memberEmail": member["email"]}

    if not args.apply:
        return emit({"preview": op, "target": email, "group": group_id, **({"setupFamily": True} if op == "sync" else {})})

    return submit_and_poll(path, body, args.wait)


if __name__ == "__main__":
    try:
        main()
    except HTTPError as e:
        sys.exit(http_error_message(e))
    except (OSError, ValueError, KeyError, TypeError) as e:
        sys.exit(f"本机 GFA 连接或响应异常 {type(e).__name__}，请核对会话与任务状态")
