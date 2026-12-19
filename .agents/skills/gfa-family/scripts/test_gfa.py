"""Offline tests. No live console session, network, browser or Downloads access."""
import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import call, patch
from urllib.error import HTTPError

sys.dont_write_bytecode = True
import gfa


EMAIL = "kid@example.org"
MOTHER = "mom@example.org"
HEALTH = {"google": "OK", "antigravity": "OK", "paidTier": "g1-ultra-tier"}
CHILD = {"loginEmail": EMAIL, "id": "c", "hasPassword": True, "memberships": []}
GROUP = {"id": "g", "accountId": "m", "availableSlots": 2}
MOM = {"id": "m", "loginEmail": MOTHER, "status": "HEALTHY", "health": HEALTH, "hasToken": True}
JOINED = dict(CHILD, hasToken=True, health=HEALTH, memberships=[{"status": "ACTIVE", "familyGroup": GROUP}])


class ConsoleTests(unittest.TestCase):
    def setUp(self):
        for name in ("_opener", "_get_token"):
            guard = patch.object(gfa, name, side_effect=AssertionError("live session access"))
            guard.start()
            self.addCleanup(guard.stop)
        mock_api = patch.object(gfa, "api")
        self.api = mock_api.start()
        self.addCleanup(mock_api.stop)

    def cli(self, *args, stdin=""):
        output = io.StringIO()
        with patch.object(sys, "stdin", io.StringIO(stdin)), redirect_stdout(output):
            gfa.main(list(args))
        return output.getvalue().strip()

    def test_parser(self):
        legacy = ("health runtime login status members tasks task retry-task cancel-task import-mother "
                  "import-child sync-mother confirm-login mother-oauth mother-check sync join accept-invite "
                  "leave cancel-invite replace migrate phone-verify check-verify sms-unlock sms-codes rt "
                  "export-rt authorize extract-token consent batch batch-status batch-control")
        for name in legacy.split():
            with self.subTest(name=name):
                self.assertEqual(gfa.parse_args([name]).action, name)
        self.assertEqual(gfa.parse_args(["batch", "join", "--children", "c,d"]).children, "c,d")
        for args in [["--children", EMAIL], [EMAIL, "--children"]]:
            options = gfa.parse_args(["archive"] + args)
            self.assertTrue(options.children)
            self.assertEqual(options.target, EMAIL)
        args = gfa.parse_args(["export", "child-rt"])
        self.assertEqual((args.scope, args.format), ("in_group", "rt_only"))
        self.assertEqual(args.out_dir, str(Path.home() / "Downloads"))
        self.assertFalse(gfa.parse_args(["pair", "--mother", MOTHER]).apply)

    def test_universal_preview(self):
        separators = ["|", "\t", ":", "---", "----", "——"]
        addresses = [f"a{i}@example.org" for i in range(len(separators))]
        lines = [email + sep + "password" for email, sep in zip(addresses, separators)]
        lines[0] += "|1//example"
        text = " # ignored\n\n" + "\n".join(lines + [lines[1], "invalid"])
        for op in ("import-mother", "import-child"):
            result = json.loads(self.cli(op, stdin=text))
            self.assertEqual(result["emails"], addresses + [addresses[1], None])
            self.assertEqual(result["count"], len(lines) + 2)
            self.assertNotIn("password", str(result))
            self.assertNotIn("1//", str(result))
        self.api.assert_not_called()

    def test_import_conflicts_and_flags(self):
        details = [dict(email=EMAIL, archived=True, archiveReason="AG_DISABLED", health=HEALTH,
                        status="REGISTERED", hasToken=True)]
        self.api.return_value = dict(existingDetails=details, skipped=1, errors=["failed 1//test"])
        line = EMAIL + ":example:1//dummy"
        result = json.loads(self.cli("import-child", "--apply", stdin=line))
        self.api.assert_called_once_with("agent-accounts/import", dict(
            lines=[line], overwriteExisting=False, unarchiveExisting=False, disableSmsUnlock=False))
        self.assertEqual(result["existingDetails"], details)
        self.assertEqual((result["updated"], result["updatedEmails"]), (0, []))
        self.assertIn("1//test", result["errors"][0])
        self.cli("import-mother", "--apply", "--no-sms-unlock", "--skip-setup", "--overwrite",
                 "--unarchive", stdin=MOTHER + "|example")
        self.api.assert_called_with("accounts/bulk-import", dict(
            lines=[MOTHER + "|example"], setupFamily=False, overwriteExisting=True,
            unarchiveExisting=True, disableSmsUnlock=True))

    def test_onboard_mother_polls_exact_sync(self):
        self.api.side_effect = [
            {"updatedEmails": [MOTHER], "updated": 1},
            {"items": [dict(id="other", account={"loginEmail": "other@example.org"}, type="SYNC_FAMILY_GROUP"),
                       dict(id="t", account=MOM, type="SYNC_FAMILY_GROUP")]},
            dict(id="t", status="SUCCESS"), [MOM]]
        out = self.cli("onboard-mother", "--overwrite", "--apply", "--wait", "1",
                       "--no-sms-unlock", stdin=MOTHER + "----example")
        self.assertEqual(self.api.call_args_list[2], call("tasks/t"))
        self.assertEqual(json.loads(out.splitlines()[-1])["mothers"][0]["health"], HEALTH)

    def test_onboard_child_soft_priority_and_conflict(self):
        def option(gid, count, tier="g1-ultra-tier"):
            return dict(groupId=gid, activeChildCount=count, availableSlots=3, paidTier=tier, agStatus="OK")
        rows = [dict(CHILD, id=str(i), loginEmail=f"c{i}@example.org") for i in range(4)]
        selected = [c["loginEmail"] for c in rows[:-1]]
        self.api.side_effect = [
            dict(createdEmails=selected, existingDetails=[{"email": rows[-1]["loginEmail"]}]), rows,
            [option("free", 0, "free-tier"), option("used", 1), option("empty", 0)],
            {"taskId": "one"}, {"taskId": "two"}, {"taskId": "three"}]
        out = self.cli("onboard-child", "--apply", "--no-sms-unlock", "--skip-rt",
                       stdin="\n".join(c["loginEmail"] + "|example" for c in rows))
        plan = json.loads(out.splitlines()[1])["assignments"]
        self.assertEqual([row["groupId"] for row in plan], ["empty", "used", "empty"])
        self.assertEqual([row["email"] for row in plan], selected)
        self.assertEqual(self.api.call_args_list[3], call("agent-accounts/0/join",
                         {"groupId": "empty", "disableSmsUnlock": True, "skipRtCapture": True}))

    def test_existing_child_preview_no_post(self):
        self.api.side_effect = [[CHILD], [dict(groupId="g", activeChildCount=2, availableSlots=2)]]
        result = json.loads(self.cli("onboard-child", EMAIL, "--group", "g"))
        self.assertEqual(result["assignments"][0]["groupId"], "g")
        self.assertTrue(all(len(c.args) == 1 for c in self.api.call_args_list))

    def test_single_window_join(self):
        self.api.side_effect = [[CHILD], [GROUP], {"taskId": "join"}, {"status": "SUCCESS"}, [JOINED]]
        out = self.cli("join", EMAIL, "--group", "g", "--apply", "--no-sms-unlock")
        self.assertTrue(json.loads(out.splitlines()[-1])["hasToken"])
        self.assertEqual(self.api.call_args_list[2].args[1], dict(
            groupId="g", disableSmsUnlock=True, skipRtCapture=False))
        self.assertFalse(any(c.args[0].endswith("/oauth") for c in self.api.call_args_list))

    def test_legacy_worker_flags(self):
        for action, suffix in [("accept-invite", "accept-invite"), ("authorize", "oauth"),
                               ("sync-mother", "sync"), ("join", "join")]:
            with self.subTest(action=action):
                extra = ["--skip-rt"] if action in ("join", "accept-invite") else []
                responses = [[MOM] if action == "sync-mother" else [CHILD]]
                if action == "join":
                    responses.append([GROUP])
                    extra.extend(["--group", "g"])
                self.api.side_effect = responses + [{}]
                self.cli(action, MOTHER if action == "sync-mother" else EMAIL, "--apply",
                         "--no-sms-unlock", *extra)
                path, body = self.api.call_args.args
                self.assertTrue(path.endswith("/" + suffix))
                self.assertTrue(body["disableSmsUnlock"])
                if extra:
                    self.assertTrue(body["skipRtCapture"])

    def test_pair_tracks_related_tasks_only(self):
        accept = {"id": "accept", "createdAt": "2026-01-02", "type": "ACCEPT_INVITE",
                  "account": MOM, "familyGroup": GROUP, "payload": json.dumps({"email": EMAIL})}
        self.api.side_effect = [
            {"taskId": "parent", "motherId": "m", "familyGroupId": "g", "children": [CHILD]},
            {"createdAt": "2026-01-01", "status": "SUCCESS"},
            {"items": [dict(accept, id="old", createdAt="2025-01-01"),
                       dict(accept, id="wrong", familyGroup={"id": "other"}), accept]},
            {"status": "SUCCESS"}, [MOM], [GROUP], [JOINED]]
        out = self.cli("pair", "--mother", MOTHER, "--apply", "--no-sms-unlock", "--wait", "1", stdin=EMAIL)
        self.api.assert_any_call("tasks/accept")
        self.assertEqual(self.api.call_args_list[0].args[1], dict(
            motherEmail=MOTHER, childLines=[EMAIL], overwriteExisting=False, unarchiveExisting=False,
            disableSmsUnlock=True, dryRun=False))
        result = json.loads(out.splitlines()[-1])
        self.assertTrue(result["children"][0]["hasToken"])
        self.assertEqual(result["children"][0]["groups"][0]["status"], "ACTIVE")

    def test_audit(self):
        self.api.side_effect = [
            [dict(GROUP, accountId="expired", childCount=1)],
            [MOM, dict(MOM, id="expired", subscriptionStatus="EXPIRED")],
            [CHILD, dict(CHILD, banned=True, health={"google": "REAUTH", "antigravity": "VERIFY"})]]
        result = json.loads(self.cli("audit", "--probe").splitlines()[-1])
        self.assertEqual(self.api.call_count, 3)
        for field in ("realUltra", "freeWithChildren", "standby", "REAUTH", "VERIFY", "DISABLED"):
            self.assertEqual(len(result[field]), 1)
        self.api.side_effect = [{"total": 0}, []]
        self.cli("audit", "--children", "--probe", "--apply", "--only-in-group")
        self.api.assert_any_call("agent-accounts/batch-check-verification",
                                 {"confirmGeneration": True, "onlyInGroup": True})

    def test_archive_evict_and_restore(self):
        target = {"email": EMAIL, "activeMemberships": [{"groupId": "g", "motherEmail": MOTHER}]}
        self.api.side_effect = [{"targets": [target]}]
        self.cli("archive", "--children", EMAIL, "--evict")
        self.api.assert_called_once_with("agent-accounts/archive", {"dryRun": True, "emails": [EMAIL]})
        self.api.side_effect = [{"archived": [target]}, {"taskId": "remove"}, {"status": "PENDING"}]
        self.cli("archive", "--children", "--match", "ag-disabled", "--evict", "--apply")
        self.api.assert_any_call("family-groups/g/remove-member", {"memberEmail": EMAIL}, method="POST")
        self.api.side_effect = [[dict(CHILD, archivedAt="date", archiveReason="AG_DISABLED"), CHILD], {}]
        self.cli("unarchive", "--children", "--match", "ag-disabled")
        self.api.assert_called_with("agent-accounts/unarchive", {"ids": ["c"], "dryRun": True})

    def test_explicit_reason_survives_server_match_inference(self):
        self.api.side_effect = [{"targets": [{"id": "c"}]}, {"count": 1}]
        self.cli("archive", "--children", "--match", "verify-stuck", "--reason",
                 "PHONE_AFTER_TOTP", "--note", "reviewed", "--apply")
        self.assertEqual(self.api.call_args_list, [
            call("agent-accounts/archive", {"dryRun": True, "match": "verify-stuck"}),
            call("agent-accounts/archive", {"dryRun": False, "ids": ["c"],
                                            "reason": "PHONE_AFTER_TOTP", "note": "reviewed"})])

    def test_evict_free(self):
        self.api.side_effect = [{"taskIds": ["evict"]}, {"status": "SUCCESS"}]
        out = self.cli("evict-free", MOTHER, "--apply", "--wait", "1")
        self.api.assert_any_call("family-ops/evict-free", {"motherEmails": [MOTHER], "dryRun": False})
        self.api.assert_any_call("tasks/evict")
        self.assertFalse(json.loads(out.splitlines()[0])["motherArchived"])
        with self.assertRaises(SystemExit):
            self.cli("evict-free", "--force-paid", "--apply")

    def test_migrate_and_group_sync_propagate_no_sms_unlock(self):
        self.api.side_effect = [[CHILD], [GROUP], {"taskId": "mig"}, {"status": "PENDING"}]
        self.cli("migrate", EMAIL, "--group", "g", "--skip-rt", "--no-sms-unlock", "--apply")
        self.assertEqual(self.api.call_args_list[2], call("agent-accounts/c/migrate", {
            "newGroupId": "g", "disableSmsUnlock": True, "skipRtCapture": True}, method="POST"))
        self.api.reset_mock()
        self.api.side_effect = [[GROUP], {"taskId": "syn"}, {"status": "PENDING"}]
        self.cli("sync", "--group", "g", "--no-sms-unlock", "--apply")
        self.assertEqual(self.api.call_args_list[1], call("family-groups/g/sync", {
            "disableSmsUnlock": True}, method="POST"))

    def test_export_write_error_preserves_previous_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            manifest = Path(tmp) / "manifest.json"
            old = Path(tmp) / "GFA-可用子号RT-2000-01-01_0000.json"
            old.write_text('[{"refresh_token":"1//keep"}]')
            manifest.write_text(json.dumps({"child-rt": str(old)}))
            self.api.return_value = {"items": [{"refresh_token": "1//new"}]}
            with patch.object(gfa, "MANIFEST", manifest), \
                    patch.object(gfa, "write_secret_file", side_effect=OSError("disk full")), \
                    self.assertRaises(OSError):
                gfa.export_files(gfa.parse_args(["export", "child-rt", "--out-dir", tmp]))
            self.assertTrue(old.exists())
            self.assertIn("1//keep", old.read_text())

    def test_browser_explicit_and_dry_run(self):
        self.api.return_value = {"active": True, "targetUrl": "https://accounts.google.com/o/oauth2",
                                 "tabs": [{"id": "1", "title": "Google", "url": "https://accounts.google.com/o/oauth2"}]}
        prefix = "family-ops/manual-window/"
        out = self.cli("browser", EMAIL, "--new-totp", "private", "--dry-run")
        self.api.assert_not_called()
        status_out = json.loads(self.cli("browser", "--status"))
        self.api.assert_called_with(prefix + "status")
        self.assertEqual(status_out["targetUrl"], "https://accounts.google.com/o/oauth2")
        self.assertEqual(status_out["tabs"][0]["url"], "https://accounts.google.com/o/oauth2")
        self.cli("browser", EMAIL, "--open", "--url", "https://example.org")
        self.api.assert_called_with(prefix + "open", {"email": EMAIL, "url": "https://example.org"})
        self.cli("browser", EMAIL, "--oauth", "--wait", "60")
        self.api.assert_called_with(prefix + "oauth", {"email": EMAIL, "waitMs": 60000})
        self.cli("browser", EMAIL, "--totp", "--new-totp", "-", stdin="example")
        self.api.assert_called_with(prefix + "totp", {"email": EMAIL, "newTotpSecret": "example"})
        self.cli("browser", EMAIL, "--finish", "--sync", "--apply")
        self.api.assert_called_with(prefix + "finish", {"email": EMAIL, "triggerSync": True})

    def test_legacy_export(self):
        self.api.return_value = [dict(email=EMAIL, refresh_token="new"), dict(email=EMAIL, rt="old")]
        self.assertEqual(self.cli("export-rt", "--stdout"), EMAIL + "----new\n" + EMAIL + "----old")

    def test_exports_and_manifest(self):
        with tempfile.TemporaryDirectory() as tmp:
            manifest = Path(tmp) / "conf" / "manifest.json"
            self.api.return_value = {"items": [{"refresh_token": "1//fake"}], "textReport": "报告"}
            with patch.object(gfa, "MANIFEST", manifest), patch.object(gfa, "datetime") as clock, \
                    patch("os.listdir", side_effect=AssertionError), patch("os.scandir", side_effect=AssertionError):
                clock.now.return_value = datetime(2026, 12, 18, 23, 59)
                self.cli("export", "all", "--out-dir", tmp)
                self.assertEqual(clock.now.call_args.args[0].utcoffset(None), timedelta(hours=8))
                self.api.assert_any_call("family-ops/export/child-rt?scope=in_group&format=rt_only")
                old = {k: Path(v) for k, v in json.loads(manifest.read_text()).items()}
                self.assertEqual(set(old), set(gfa.EXPORTS))
                for f in [manifest, *old.values()]:
                    self.assertEqual(f.stat().st_mode & 0o777, 0o600)
                self.assertEqual(old["child-rt"].name, "GFA-可用子号RT-2026-12-18_2359.json")
                self.assertEqual(json.loads(old["child-rt"].read_text()), self.api.return_value["items"])
                self.assertEqual(old["archived"].read_text(), "报告")
                clock.now.return_value = datetime(2026, 12, 19)
                self.cli("export", "child-rt", "--out-dir", tmp)
                self.assertFalse(os.path.lexists(old["child-rt"]))
                self.assertTrue(old["mothers"].exists())
                first = Path(json.loads(manifest.read_text())["child-rt"])
                self.cli("export", "child-rt", "--out-dir", tmp, "--keep-old")
                second = Path(json.loads(manifest.read_text())["child-rt"])
                self.assertNotEqual(first, second)
                self.assertTrue(first.exists() and second.exists())
                before = manifest.read_text()
                result = self.cli("export", "all", "--stdout")
                self.assertEqual(json.loads(result)["archived"], "报告")
                self.assertEqual(manifest.read_text(), before)

    def test_pair_private_input_and_conflict(self):
        self.api.return_value = {"conflict": True, "queued": False}
        output = self.cli("pair", "--mother", "-", "--no-sms-unlock",
                          stdin=f"# ignore\n{MOTHER}|secret\n{EMAIL}:secret")
        self.assertNotIn("secret", output)
        self.api.assert_called_once_with("family-ops/pair", {
            "motherLine": MOTHER + "|secret", "childLines": [EMAIL + ":secret"],
            "disableSmsUnlock": True, "overwriteExisting": False, "unarchiveExisting": False,
            "dryRun": True})

    def test_import_skipped_child_never_joins(self):
        self.api.return_value = {"skippedEmails": [EMAIL], "existingDetails": [
            {"email": EMAIL, "archived": True, "archiveReason": "AG_DISABLED"}]}
        report = json.loads(self.cli("onboard-child", "--apply", stdin=EMAIL + "|test"))
        self.assertEqual(report["existingDetails"][0]["archiveReason"], "AG_DISABLED")
        self.assertEqual(self.api.call_count, 1)

    def test_invalid_export_cannot_delete_previous(self):
        with tempfile.TemporaryDirectory() as tmp:
            manifest = Path(tmp) / "manifest.json"
            old = Path(tmp) / "GFA-可用子号RT-2000-01-01_0000.json"
            old.write_text("[]")
            manifest.write_text(json.dumps({"child-rt": str(old)}))
            with patch.object(gfa, "MANIFEST", manifest), self.assertRaises(SystemExit):
                self.api.return_value = {"items": None}
                self.cli("export", "child-rt", "--out-dir", tmp)
            self.assertTrue(old.exists())

    def test_poll_many_uses_shared_deadline(self):
        self.api.side_effect = [{"status": "RUNNING"}, {"status": "SUCCESS"}, {"status": "SUCCESS"}]
        with patch.object(gfa.time, "sleep"), patch.object(gfa.time, "monotonic", return_value=0):
            tasks = gfa.poll_many(["a", "b"], 2)
        self.assertEqual(self.api.call_args_list, [call("tasks/a"), call("tasks/b"), call("tasks/a")])
        self.assertEqual([t["status"] for t in tasks], ["SUCCESS", "SUCCESS"])

    def test_http_error(self):
        for value in ("错误信息 1//example", ["错误信息", "1//example"]):
            error = HTTPError("http://example.invalid", 400, "Bad Request", {},
                              io.BytesIO(json.dumps({"message": value}).encode()))
            message = gfa.http_error_message(error)
            self.assertIn("400", message)
            self.assertIn("错误信息", message)
            self.assertIn("1//example", message)


class SessionTests(unittest.TestCase):
    def test_401_refreshes_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            session = Path(tmp) / "family-session"
            creds = Path(tmp) / "admin-creds.json"
            session.write_text("expired")
            creds.write_text(json.dumps({"email": "test@example.org", "password": "fixture"}))
            error = HTTPError("http://example.invalid", 401, "Unauthorized", {}, io.BytesIO())
            with patch.object(gfa, "SESSION", session), patch.object(gfa, "CREDS", creds), \
                    patch.object(gfa, "_raw_request", side_effect=[error, {"accessToken": "new"}, {}]) as raw:
                self.assertEqual(gfa.api("accounts"), {})
                self.assertEqual(raw.call_count, 3)
                self.assertEqual(raw.call_args.kwargs["token"], "new")
                self.assertEqual(session.read_text(), "new")
                self.assertEqual(session.stat().st_mode & 0o777, 0o600)


if __name__ == "__main__":
    unittest.main()
