"""Saved views, the raw-body upload hand-over, the public pages and the static file headers."""
import os
import time
from pathlib import Path

import pytest
from fastapi import HTTPException
from sqlmodel import select

import app.routers.branding as branding_router
from app import workdir
from app.config import settings
from app.main import FrontendFiles
from app.models import AssetStatus, AuditEvent, Role, ShareLink, ViewBookmark, VolumeAccess

SPEC = {"options": {"mode": "dvr", "windowCenter": 0.5, "cam": [1, 2, 3]}}


def bookmarks_url(volume_id):
    return f"/api/volumes/{volume_id}/bookmarks"


# --------------------------------------------------------------------------- bookmarks

class TestBookmarks:
    """Every bookmark is in the database and belongs to its maker; it is private unless made public."""

    def create(self, client, who, auth, volume, name="Front view", spec=None, expect=200, **extra):
        response = client.post(
            bookmarks_url(volume.id), json={"name": name, "spec": SPEC if spec is None else spec, **extra}, headers=auth(who),
        )
        assert response.status_code == expect, response.text
        return response.json()

    def grant(self, db, volume, *users):
        for user in users:
            db.add(VolumeAccess(user_id=user.id, volume_id=volume.id))
        db.commit()

    def names(self, client, who, auth, volume):
        return [b["name"] for b in client.get(bookmarks_url(volume.id), headers=auth(who)).json()]

    # ----- who may make them

    def test_every_account_with_access_can_make_bookmarks(self, client, editor, reader, auth, make_volume, db):
        volume = make_volume()
        self.create(client, reader, auth, volume, expect=404)   # a reader without a grant does not even see the volume
        self.grant(db, volume, reader)
        created = self.create(client, reader, auth, volume)
        assert created["mine"] and created["can_edit"] and created["created_by_name"] == reader.username
        assert created["spec"]["options"]["mode"] == "dvr"
        assert self.create(client, editor, auth, volume)["mine"]

    def test_a_share_guest_cannot_make_bookmarks(self, client, make_volume, create_share, open_share):
        volume = make_volume()
        guest = open_share(create_share(volume.id)["code"])
        assert client.post(bookmarks_url(volume.id), json={"name": "x", "spec": SPEC}, headers=guest).status_code == 403

    def test_a_bookmark_is_private_unless_made_public(self, client, editor, auth, make_volume):
        volume = make_volume()
        assert self.create(client, editor, auth, volume)["is_public"] is False
        assert self.create(client, editor, auth, volume, "Shown", is_public=True)["is_public"] is True

    # ----- who may see them

    def test_a_private_bookmark_is_seen_only_by_its_owner(self, client, editor, reader, reader2, admin, auth, make_volume, db):
        volume = make_volume()
        self.grant(db, volume, reader, reader2)
        mine = self.create(client, reader, auth, volume, "mine")
        assert self.names(client, reader, auth, volume) == ["mine"]
        for other in (editor, admin, reader2):
            assert self.names(client, other, auth, volume) == []
            assert client.get(f"{bookmarks_url(volume.id)}/{mine['id']}", headers=auth(other)).status_code == 404

    def test_a_public_bookmark_is_seen_by_everybody_who_sees_the_volume(self, client, editor, reader, reader2, auth, make_volume, db):
        volume = make_volume()
        self.grant(db, volume, reader)
        created = self.create(client, editor, auth, volume, is_public=True)
        assert self.names(client, reader, auth, volume) == ["Front view"]
        seen = client.get(f"{bookmarks_url(volume.id)}/{created['id']}", headers=auth(reader)).json()
        assert seen["mine"] is False and seen["can_edit"] is False and seen["created_by_name"] == editor.username
        assert client.get(bookmarks_url(volume.id), headers=auth(reader2)).status_code == 404  # no grant: no volume, no bookmarks

    def test_a_guest_sees_the_public_bookmarks_only(self, client, editor, auth, make_volume, create_share, open_share):
        volume = make_volume()
        self.create(client, editor, auth, volume, "private")
        public = self.create(client, editor, auth, volume, "public", is_public=True)
        guest = open_share(create_share(volume.id)["code"])
        assert [b["name"] for b in client.get(bookmarks_url(volume.id), headers=guest).json()] == ["public"]
        assert client.get(f"{bookmarks_url(volume.id)}/{public['id']}", headers=guest).status_code == 200

    def test_list_is_sorted_by_name_ignoring_case(self, client, editor, auth, make_volume):
        volume = make_volume()
        for name in ("banana", "Apple", "cherry"):
            self.create(client, editor, auth, volume, name)
        assert self.names(client, editor, auth, volume) == ["Apple", "banana", "cherry"]

    # ----- changing them

    def test_only_the_owner_changes_a_bookmark(self, client, editor, reader, auth, make_volume, db):
        volume = make_volume()
        self.grant(db, volume, reader)
        created = self.create(client, editor, auth, volume, is_public=True)
        url = f"{bookmarks_url(volume.id)}/{created['id']}"
        assert client.put(url, json={"name": "x", "spec": SPEC}, headers=auth(reader)).status_code == 403
        assert client.patch(url, json={"is_public": False}, headers=auth(reader)).status_code == 403
        assert client.delete(url, headers=auth(reader)).status_code == 403
        assert client.get(url, headers=auth(reader)).status_code == 200

    def test_update_keeps_the_visibility_unless_it_is_given(self, client, editor, auth, make_volume):
        volume = make_volume()
        created = self.create(client, editor, auth, volume, is_public=True)
        url = f"{bookmarks_url(volume.id)}/{created['id']}"
        updated = client.put(url, json={"name": "Renamed", "spec": {"options": {"mode": "mip"}}}, headers=auth(editor)).json()
        assert updated["name"] == "Renamed" and updated["spec"]["options"]["mode"] == "mip" and updated["is_public"] is True
        assert client.put(url, json={"name": "Renamed", "spec": SPEC, "is_public": False}, headers=auth(editor)).json()["is_public"] is False

    def test_patch_renames_and_changes_visibility_without_the_view(self, client, editor, auth, make_volume):
        volume = make_volume()
        created = self.create(client, editor, auth, volume)
        url = f"{bookmarks_url(volume.id)}/{created['id']}"
        patched = client.patch(url, json={"is_public": True}, headers=auth(editor)).json()
        assert patched["is_public"] is True and patched["name"] == "Front view" and patched["spec"] == created["spec"]
        assert client.patch(url, json={"name": "  New   name "}, headers=auth(editor)).json()["name"] == "New name"
        assert client.patch(url, json={"name": " "}, headers=auth(editor)).status_code == 400

    def test_delete(self, client, editor, auth, make_volume):
        volume = make_volume()
        created = self.create(client, editor, auth, volume)
        url = f"{bookmarks_url(volume.id)}/{created['id']}"
        assert client.delete(url, headers=auth(editor)).status_code == 200
        assert client.get(url, headers=auth(editor)).status_code == 404

    def test_an_admin_looks_after_public_bookmarks_but_cannot_touch_private_ones(self, client, editor, admin, auth, make_volume):
        volume = make_volume()
        private = self.create(client, editor, auth, volume, "private")
        public = self.create(client, editor, auth, volume, "public", is_public=True)
        assert client.delete(f"{bookmarks_url(volume.id)}/{private['id']}", headers=auth(admin)).status_code == 404
        seen = client.get(f"{bookmarks_url(volume.id)}/{public['id']}", headers=auth(admin)).json()
        assert seen["can_edit"] is True and seen["mine"] is False
        assert client.delete(f"{bookmarks_url(volume.id)}/{public['id']}", headers=auth(admin)).status_code == 200

    def test_a_bookmark_without_an_owner_is_public_and_looked_after_by_staff(self, client, editor, reader, auth, make_volume, db):
        volume = make_volume()
        self.grant(db, volume, reader)
        row = ViewBookmark(volume_id=volume.id, name="old", spec='{"options": {}}', is_public=True)
        db.add(row)
        db.commit()
        url = f"{bookmarks_url(volume.id)}/{row.id}"
        assert client.get(url, headers=auth(reader)).json()["can_edit"] is False
        assert client.get(url, headers=auth(editor)).json()["can_edit"] is True
        assert client.delete(url, headers=auth(editor)).status_code == 200

    def test_names(self, client, editor, auth, make_volume):
        volume = make_volume()
        assert self.create(client, editor, auth, volume, "  a   b  ")["name"] == "a b"
        self.create(client, editor, auth, volume, "   ", expect=400)
        self.create(client, editor, auth, volume, "x" * 81, expect=400)
        self.create(client, editor, auth, volume, "x" * 80)

    def test_a_bookmark_cannot_be_reached_through_another_volume(self, client, editor, auth, make_volume):
        a, b = make_volume("vol-a"), make_volume("vol-b")
        created = self.create(client, editor, auth, a, is_public=True)
        assert client.get(f"{bookmarks_url(b.id)}/{created['id']}", headers=auth(editor)).status_code == 404
        assert client.delete(f"{bookmarks_url(b.id)}/{created['id']}", headers=auth(editor)).status_code == 404
        assert client.put(f"{bookmarks_url(b.id)}/{created['id']}", json={"name": "x", "spec": SPEC}, headers=auth(editor)).status_code == 404
        assert client.patch(f"{bookmarks_url(b.id)}/{created['id']}", json={"name": "x"}, headers=auth(editor)).status_code == 404

    def test_limit_per_user_and_volume_comes_from_the_settings(self, client, editor, reader, auth, make_volume, db, monkeypatch):
        volume = make_volume()
        self.grant(db, volume, reader)
        monkeypatch.setattr(settings, "MAX_BOOKMARKS_PER_USER", 3)
        for i in range(3):
            self.create(client, editor, auth, volume, f"b{i}")
        self.create(client, editor, auth, volume, "one too many", expect=400)
        self.create(client, reader, auth, volume)                      # the limit is each user's own
        self.create(client, editor, auth, make_volume("vol-b"))        # ...and each volume's
        # saving under the name of an existing bookmark replaces it (the client does that with PUT), so it is not a new one
        first = self.names(client, editor, auth, volume)[0]
        assert first == "b0"
        monkeypatch.setattr(settings, "MAX_BOOKMARKS_PER_USER", 0)     # 0 = no limit
        self.create(client, editor, auth, volume, "no limit now")

    def test_the_limit_settings_are_read_from_the_environment(self):
        import subprocess
        import sys
        code = "from app.config import settings; print(settings.MAX_BOOKMARKS_PER_USER, settings.MAX_PATHS_PER_USER)"
        backend = Path(__file__).resolve().parents[1]

        def limits(**env):
            out = subprocess.run([sys.executable, "-c", code], cwd=backend, capture_output=True, text=True, check=True,
                                 env={**{k: v for k, v in os.environ.items() if not k.startswith("VG_MAX_")}, **env})
            return out.stdout.split()
        assert limits() == ["10", "5"]
        assert limits(VG_MAX_BOOKMARKS_PER_USER="7", VG_MAX_PATHS_PER_USER="0") == ["7", "0"]
        assert limits(VG_MAX_BOOKMARKS_PER_USER="") == ["10", "5"]

    @pytest.mark.parametrize("spec", [
        {"options": {"mode": "not-a-mode"}},
        {"options": {"cam": [1, 2]}},
        {"options": {"clipMin": [0, 0]}},
        {"options": {"tfColorStops": [{"pos": 0.5, "color": "red"}]}},
        {"options": {"upAxis": "w"}},
        {"options": {}, "min_level": 65},
        {"options": {}, "thumb": "data:text/html;base64,PHNjcmlwdD4="},
        {"options": {}, "thumb": "javascript:alert(1)"},
        {"options": {}, "slices": {f"k{i}": "v" for i in range(21)}},
        {"options": {}, "slices": {"k": "v" * 4001}},
        {"options": {}, "slices": {"notes": "v" * 20001}},
        {"options": {}, "slices": {"roi": "v" * 20001}},
        {"options": {}, "slices": {"meas": "v" * 20001}},
        {},
    ])
    def test_invalid_specs_are_refused(self, client, editor, auth, make_volume, spec):
        volume = make_volume()
        self.create(client, editor, auth, volume, spec=spec, expect=422)

    def test_a_jpeg_thumbnail_is_accepted(self, client, editor, auth, make_volume):
        volume = make_volume()
        spec = {"options": {}, "thumb": "data:image/jpeg;base64,/9j/4AAQ"}
        assert self.create(client, editor, auth, volume, spec=spec)["spec"]["thumb"].startswith("data:image/jpeg;base64,")

    def test_deleting_the_volume_deletes_its_bookmarks(self, client, editor, auth, make_volume, db):
        volume = make_volume()
        self.create(client, editor, auth, volume)
        client.delete(f"/api/volumes/{volume.id}", headers=auth(editor))
        assert db.exec(select(ViewBookmark)).all() == []

    # ----- short links (/s/<code>): editors only

    def test_an_editor_makes_a_short_link_to_a_bookmark(self, client, editor, auth, make_volume, create_share, open_share):
        volume = make_volume()
        private = self.create(client, editor, auth, volume, "private")
        share = create_share(volume.id, view_query=f"bookmark={private['id']}")
        location = client.get(f"/s/{share['code']}", follow_redirects=False).headers["location"]
        assert f"bookmark={private['id']}" in location
        # the link is what lets the guest read it, though it is private
        guest = open_share(share["code"])
        assert client.get(f"{bookmarks_url(volume.id)}/{private['id']}", headers=guest).status_code == 200
        assert [b["name"] for b in client.get(bookmarks_url(volume.id), headers=guest).json()] == ["private"]

    def test_a_short_link_opens_only_the_bookmark_it_names(self, client, editor, auth, make_volume, create_share, open_share):
        volume = make_volume()
        linked = self.create(client, editor, auth, volume, "linked")
        other = self.create(client, editor, auth, volume, "other")
        guest = open_share(create_share(volume.id, view_query=f"bookmark={linked['id']}")["code"])
        assert client.get(f"{bookmarks_url(volume.id)}/{other['id']}", headers=guest).status_code == 404

    def test_measurements_regions_and_notes_are_kept_with_the_bookmark_and_longer_than_other_parameters(self, client, editor, auth, make_volume):
        volume = make_volume()
        slices = {"layout": "quad", "meas": "a:1,2,3,4,5,6,7,8,9;p:" + ",".join(["1,1,1"] * 24), "roi": "r:xy,5,1,2,3,4,5,3", "notes": "1,2,3," + "%C4%8D" * 140}
        saved = self.create(client, editor, auth, volume, spec={"options": {}, "slices": slices})
        got = client.get(f"{bookmarks_url(volume.id)}/{saved['id']}", headers=auth(editor)).json()
        assert got["spec"]["slices"] == slices
        longer = {"notes": "n" * 15000}
        assert self.create(client, editor, auth, volume, "long", spec={"options": {}, "slices": longer})["spec"]["slices"] == longer

    def test_a_guest_with_a_short_link_sees_the_notes_of_the_bookmark_it_names(self, client, editor, auth, make_volume, create_share, open_share):
        volume = make_volume()
        notes = "10,20,30,crack%2C%20near%20the%20edge"
        linked = self.create(client, editor, auth, volume, "with notes", spec={"options": {}, "slices": {"notes": notes, "roi": "e:xz,3,1,2,3,9,2,8"}})
        guest = open_share(create_share(volume.id, view_query=f"bookmark={linked['id']}")["code"])
        got = client.get(f"{bookmarks_url(volume.id)}/{linked['id']}", headers=guest)
        assert got.status_code == 200
        assert got.json()["spec"]["slices"]["notes"] == notes
        assert got.json()["spec"]["slices"]["roi"] == "e:xz,3,1,2,3,9,2,8"

    def test_a_short_link_cannot_reach_a_bookmark_of_another_volume(self, client, editor, auth, make_volume, create_share, open_share):
        a, b = make_volume("vol-a"), make_volume("vol-b")
        secret = self.create(client, editor, auth, b, "secret")
        guest = open_share(create_share(a.id, view_query=f"bookmark={secret['id']}")["code"])
        assert client.get(f"{bookmarks_url(b.id)}/{secret['id']}", headers=guest).status_code == 404
        assert client.get(f"{bookmarks_url(a.id)}/{secret['id']}", headers=guest).status_code == 404

    def test_a_private_bookmark_of_somebody_else_cannot_be_linked(self, client, editor, auth, make_user, make_volume, create_share):
        volume = make_volume()
        other = make_user("eve-editor", Role.editor)
        theirs = self.create(client, other, auth, volume, "theirs")
        create_share(volume.id, view_query=f"bookmark={theirs['id']}", expect=403)
        client.patch(f"{bookmarks_url(volume.id)}/{theirs['id']}", json={"is_public": True}, headers=auth(other))
        create_share(volume.id, view_query=f"bookmark={theirs['id']}")

    def test_readers_cannot_make_short_links(self, client, reader, auth, make_volume, db):
        volume = make_volume()
        self.grant(db, volume, reader)
        mine = self.create(client, reader, auth, volume)
        body = {"asset_type": "volume", "asset_id": volume.id, "view_query": f"bookmark={mine['id']}"}
        assert client.post("/api/shares", json=body, headers=auth(reader)).status_code == 403


def older_link(db, volume_id, view_query, code):
    """A working short link as one made before an item could have only one: put straight into the database."""
    from datetime import timedelta
    from app.utils import get_utc_now
    now = get_utc_now()
    db.add(ShareLink(code=code, asset_type="volume", asset_id=volume_id, view_query=view_query,
                     created_at=now - timedelta(days=1), expires_at=now + timedelta(days=1)))
    db.commit()
    return code


class TestBookmarkShortLinksOnDelete:
    """Deleting a bookmark disables the short links that open it, and the owner can be warned beforehand."""

    def make(self, client, editor, auth, volume, create_share, n_links=2, name="Front", db=None):
        """A bookmark with `n_links` short links: one made as usual, the others older ones (from before the rule)."""
        created = client.post(bookmarks_url(volume.id), json={"name": name, "spec": SPEC}, headers=auth(editor)).json()
        query = f"bookmark={created['id']}"
        codes = [create_share(volume.id, view_query=query)["code"]] if n_links else []
        codes += [older_link(db, volume.id, query, f"old-{created['id']}-{i}") for i in range(1, n_links)]
        return created, codes

    def test_the_bookmark_counts_the_short_links_that_still_work(self, client, editor, reader, auth, make_volume, create_share, db):
        volume = make_volume()
        db.add(VolumeAccess(user_id=reader.id, volume_id=volume.id))
        db.commit()
        created, codes = self.make(client, editor, auth, volume, create_share, n_links=2, db=db)
        other = client.post(bookmarks_url(volume.id), json={"name": "Other", "spec": SPEC}, headers=auth(editor)).json()
        create_share(volume.id)                                                      # a link to the volume itself
        create_share(volume.id, view_query=f"bookmark={other['id']}", expires_in_minutes=60)
        listed = {b["name"]: b["short_links"] for b in client.get(bookmarks_url(volume.id), headers=auth(editor)).json()}
        assert listed == {"Front": 2, "Other": 1}
        assert client.get(f"{bookmarks_url(volume.id)}/{created['id']}", headers=auth(editor)).json()["short_links"] == 2
        # not shown to those who cannot change the bookmark
        client.patch(f"{bookmarks_url(volume.id)}/{created['id']}", json={"is_public": True}, headers=auth(editor))
        assert client.get(f"{bookmarks_url(volume.id)}/{created['id']}", headers=auth(reader)).json()["short_links"] == 0

    def test_a_revoked_link_is_not_counted(self, client, editor, auth, make_volume, create_share, db):
        volume = make_volume()
        created, codes = self.make(client, editor, auth, volume, create_share, n_links=2, db=db)
        link = db.exec(select(ShareLink).where(ShareLink.code == codes[0])).one()
        link.revoked = True
        db.add(link)
        db.commit()
        assert client.get(f"{bookmarks_url(volume.id)}/{created['id']}", headers=auth(editor)).json()["short_links"] == 1

    def test_deleting_the_bookmark_disables_its_links_and_only_its_links(self, client, editor, auth, make_volume, create_share, open_share, db):
        volume = make_volume()
        created, codes = self.make(client, editor, auth, volume, create_share, n_links=2, db=db)
        other, other_codes = self.make(client, editor, auth, volume, create_share, n_links=1, name="Other", db=db)
        plain = create_share(volume.id)["code"]
        opened = open_share(codes[0])
        assert client.get(f"{bookmarks_url(volume.id)}/{created['id']}", headers=opened).status_code == 200

        response = client.delete(f"{bookmarks_url(volume.id)}/{created['id']}", headers=auth(editor))
        assert response.status_code == 200 and response.json() == {"ok": True, "revoked_links": 2}

        for code in codes:                                              # they stop working at once, also for guests already in
            assert client.get(f"/s/{code}", follow_redirects=False).status_code != 302
        assert client.get(bookmarks_url(volume.id), headers=opened).status_code in (401, 403, 404)
        for code in (*other_codes, plain):                              # the others are untouched
            assert client.get(f"/s/{code}", follow_redirects=False).status_code == 302
        rows = {r.code: r for r in db.exec(select(ShareLink)).all()}
        assert all(rows[c].revoked for c in codes) and not any(rows[c].revoked for c in (*other_codes, plain))

    def test_the_links_stay_listed_as_revoked_and_the_audit_log_says_why(self, client, editor, auth, make_volume, create_share, db):
        volume = make_volume()
        created, codes = self.make(client, editor, auth, volume, create_share, n_links=1)
        client.delete(f"{bookmarks_url(volume.id)}/{created['id']}", headers=auth(editor))
        shares = client.get("/api/shares", headers=auth(editor)).json()
        assert [s["revoked"] for s in shares if s["code"] == codes[0]] == [True]
        event = db.exec(select(AuditEvent).where(AuditEvent.action == "share.revoke")).one()
        assert event.target_name == codes[0] and "bookmark deleted" in event.detail and event.actor_name == editor.username

    def test_a_delete_that_is_refused_disables_nothing(self, client, editor, reader, auth, make_volume, create_share, db):
        volume = make_volume()
        db.add(VolumeAccess(user_id=reader.id, volume_id=volume.id))
        db.commit()
        created, codes = self.make(client, editor, auth, volume, create_share, n_links=1)
        client.patch(f"{bookmarks_url(volume.id)}/{created['id']}", json={"is_public": True}, headers=auth(editor))
        assert client.delete(f"{bookmarks_url(volume.id)}/{created['id']}", headers=auth(reader)).status_code == 403
        assert client.get(f"/s/{codes[0]}", follow_redirects=False).status_code == 302

    def test_a_bookmark_has_one_short_link_at_most(self, client, editor, reader, auth, make_volume, create_share, db):
        volume = make_volume()
        db.add(VolumeAccess(user_id=reader.id, volume_id=volume.id))
        db.commit()
        created = client.post(bookmarks_url(volume.id), json={"name": "Front", "spec": SPEC, "is_public": True}, headers=auth(editor)).json()
        assert created["short_link"] is None
        share = create_share(volume.id, view_query=f"bookmark={created['id']}", code="front-view", expires_in_minutes=0)
        refused = create_share(volume.id, view_query=f"bookmark={created['id']}", expect=409)
        assert "/s/front-view" in refused["detail"]
        url = f"{bookmarks_url(volume.id)}/{created['id']}"
        link = client.get(url, headers=auth(editor)).json()["short_link"]
        assert link["id"] == share["id"] and link["code"] == "front-view" and link["never_expires"] is True
        assert client.get(bookmarks_url(volume.id), headers=auth(editor)).json()[0]["short_link"]["code"] == "front-view"
        assert client.get(url, headers=auth(reader)).json()["short_link"] is None     # a reader does not learn the code
        # once it is deleted (or revoked, or expired) a new one can be made
        assert client.delete(f"/api/shares/{share['id']}", headers=auth(editor)).status_code == 200
        assert client.get(url, headers=auth(editor)).json()["short_link"] is None
        create_share(volume.id, view_query=f"bookmark={created['id']}")

    def test_an_expired_link_does_not_block_a_new_one(self, client, editor, auth, make_volume, create_share, db):
        volume = make_volume()
        created = client.post(bookmarks_url(volume.id), json={"name": "Front", "spec": SPEC}, headers=auth(editor)).json()
        code = create_share(volume.id, view_query=f"bookmark={created['id']}")["code"]
        link = db.exec(select(ShareLink).where(ShareLink.code == code)).one()
        from datetime import timedelta
        from app.utils import get_utc_now
        link.expires_at = get_utc_now() - timedelta(minutes=1)
        db.add(link)
        db.commit()
        create_share(volume.id, view_query=f"bookmark={created['id']}")

    def test_deleting_a_bookmark_without_links(self, client, editor, auth, make_volume):
        volume = make_volume()
        created = client.post(bookmarks_url(volume.id), json={"name": "x", "spec": SPEC}, headers=auth(editor)).json()
        assert client.delete(f"{bookmarks_url(volume.id)}/{created['id']}", headers=auth(editor)).json()["revoked_links"] == 0


class TestLegacyBookmarks:
    def test_bookmarks_that_exist_when_the_column_is_added_become_public(self, db):
        from sqlalchemy import text
        from app.database import _add_missing_columns, engine
        with engine.begin() as conn:  # a database of the version before bookmarks had owners and visibility
            conn.execute(text("DROP TABLE viewbookmark"))
            conn.execute(text(
                "CREATE TABLE viewbookmark (id INTEGER PRIMARY KEY, volume_id INTEGER, name VARCHAR, spec VARCHAR, "
                "created_by INTEGER, created_at DATETIME, updated_at DATETIME)"
            ))
            conn.execute(text("INSERT INTO viewbookmark (id, volume_id, name, spec) VALUES (1, 1, 'old', '{}')"))
        _add_missing_columns()
        with engine.begin() as conn:
            assert conn.execute(text("SELECT is_public FROM viewbookmark WHERE id = 1")).scalar() == 1


# --------------------------------------------------------------------------- uploads

class TestUploadAuth:
    def test_nginx_asks_before_it_writes_to_disk(self, client, editor, reader, auth):
        assert client.get("/api/uploads/auth", headers=auth(editor)).status_code == 204
        assert client.get("/api/uploads/auth", headers=auth(reader)).status_code == 403
        assert client.get("/api/uploads/auth").status_code == 401


class TestStageUpload:
    def put(self, client, headers, kind="volume", name="stack.zip", body=b"PK\x03\x04data", **kw):
        return client.put(f"/api/uploads/{kind}", params={"name": name}, content=body, headers=headers, **kw)

    def test_a_body_sent_straight_to_the_app_is_staged_under_an_upload_id(self, client, editor, auth):
        response = self.put(client, auth(editor))
        assert response.status_code == 200
        body = response.json()
        assert body["size"] == 8
        staged = workdir.staging_dir("volume") / body["upload_id"]
        assert staged.read_bytes() == b"PK\x03\x04data"
        assert body["upload_id"].startswith(f"u{editor.id}_") and body["upload_id"].endswith("__stack.zip")

    def test_meshes_are_staged_in_the_data_folder(self, client, editor, auth):
        upload_id = self.put(client, auth(editor), "mesh", "scan.ply").json()["upload_id"]
        assert (settings.DATA_DIR / ".uploads" / upload_id).is_file()

    def test_an_empty_body_is_refused_and_leaves_nothing_behind(self, client, editor, auth):
        assert self.put(client, auth(editor), body=b"").status_code == 400
        assert list(workdir.staging_dir("volume").iterdir()) == []

    def test_only_editors(self, client, reader, auth):
        assert self.put(client, auth(reader)).status_code == 403
        assert self.put(client, {}).status_code == 401

    def test_unknown_kind(self, client, editor, auth):
        assert self.put(client, auth(editor), "executable").status_code == 422

    def test_the_name_is_required_and_bounded(self, client, editor, auth):
        assert client.put("/api/uploads/volume", content=b"x", headers=auth(editor)).status_code == 422
        assert self.put(client, auth(editor), name="x" * 256).status_code == 422

    @pytest.mark.parametrize("name", ["../../etc/passwd", "..\\..\\windows\\win.ini", "a b;rm -rf.zip", "ünï.zip", "...zip"])
    def test_hostile_file_names_are_sanitised_into_the_staging_folder(self, client, editor, auth, name):
        upload_id = self.put(client, auth(editor), name=name).json()["upload_id"]
        assert "/" not in upload_id and "\\" not in upload_id and ".." not in upload_id.split("__", 1)[1]
        assert (workdir.staging_dir("volume") / upload_id).is_file()

    @pytest.mark.parametrize("announced", ["../../etc/passwd", "/etc/passwd", "gallery.db", "12345", "abcdefghij", "0000000001/../x"])
    def test_a_forged_x_upload_file_header_cannot_name_an_arbitrary_file(self, client, editor, auth, announced):
        # Behind nginx the header is set by nginx only; without it a client could send one. Only a name that
        # looks like an nginx temp file (ten digits) inside the staging folder is accepted.
        response = self.put(client, {**auth(editor), "X-Upload-File": announced}, body=b"")
        assert response.status_code == 400

    def test_a_real_hand_over_is_renamed_not_copied(self, client, editor, auth):
        staging = workdir.staging_dir("volume")
        handed = staging / "0000000042"
        handed.write_bytes(b"from nginx")
        response = self.put(client, {**auth(editor), "X-Upload-File": "/some/other/mount/0000000042"}, body=b"")
        assert response.status_code == 200 and response.json()["size"] == 10
        assert not handed.exists()
        assert (staging / response.json()["upload_id"]).read_bytes() == b"from nginx"


class TestWorkdirClaims:
    def stage(self, user_id=1, kind="volume", name="a.zip"):
        upload_id = workdir.new_upload_id(user_id, name)
        path = workdir.staging_dir(kind)
        path.mkdir(parents=True, exist_ok=True)
        (path / upload_id).write_bytes(b"x")
        return upload_id

    def test_the_owner_can_claim(self):
        claimed = workdir.claim_upload(self.stage(5), "volume", 5)
        assert claimed.filename == "a.zip" and claimed.path.is_file()

    def test_another_user_cannot_claim_it(self):
        with pytest.raises(HTTPException) as exc:
            workdir.claim_upload(self.stage(5), "volume", 6)
        assert exc.value.status_code == 400

    @pytest.mark.parametrize("bad", ["", None, "nope", "u5_short__a.zip", "../u5_" + "a" * 32 + "__a.zip", "u5_" + "g" * 32 + "__a.zip"])
    def test_malformed_ids_are_refused(self, bad):
        with pytest.raises(HTTPException):
            workdir.claim_upload(bad, "volume", 5)

    def test_the_wrong_kind(self):
        with pytest.raises(HTTPException):
            workdir.claim_upload(self.stage(5, "volume"), "mesh", 5)

    def test_a_staged_file_can_only_be_reserved_once(self):
        claimed = workdir.claim_upload(self.stage(5), "volume", 5)
        workdir.reserve_uploads([claimed.path])
        try:
            with pytest.raises(HTTPException):
                workdir.reserve_uploads([claimed.path])
        finally:
            workdir.drop_staged([(claimed.path, None)])
        assert not claimed.path.exists()

    def test_the_same_file_twice_in_one_request_is_refused(self):
        claimed = workdir.claim_upload(self.stage(5), "volume", 5)
        with pytest.raises(HTTPException):
            workdir.reserve_uploads([claimed.path, claimed.path])

    @pytest.mark.parametrize("name,expected", [
        ("scan.ply", "scan.ply"), ("../../x.zip", "x.zip"), ("a b.zip", "a_b.zip"), ("", "upload"), (".hidden", "hidden"),
        ("C:\\temp\\scan.obj", "scan.obj"),
    ])
    def test_safe_filename(self, name, expected):
        assert workdir.safe_filename(name) == expected

    def test_old_unclaimed_uploads_are_swept_and_nginx_temp_files_are_not(self):
        staging = workdir.staging_dir("volume")
        old, fresh, nginx_temp = staging / "u1_old", staging / "u1_fresh", staging / "0000000007"
        for f in (old, fresh, nginx_temp):
            f.write_bytes(b"x")
        long_ago = time.time() - 3600 * (settings.UPLOAD_STAGING_MAX_AGE_HOURS + 1)
        os.utime(old, (long_ago, long_ago))
        os.utime(nginx_temp, (long_ago, long_ago))
        workdir.sweep_staging(force=True)
        assert not old.exists() and fresh.exists() and nginx_temp.exists()


# --------------------------------------------------------------------------- public pages and static files

class TestBranding:
    def test_is_public(self, client):
        response = client.get("/api/branding")
        assert response.status_code == 200
        assert isinstance(response.json(), dict)

    def test_missing_logo_is_a_404_not_an_error(self, client, monkeypatch):
        monkeypatch.setattr(branding_router, "logo_path", lambda key: None)
        assert client.get("/api/branding/logo").status_code == 404
        assert client.get("/api/branding/logo-dark").status_code == 404


class TestStaticFiles:
    @pytest.mark.parametrize("name", ["volume.3fa9c0d1b2e4.js", "style.9bd1e0c4a7f2.css", "volume.3fa9c0d1b2e4.js.map"])
    def test_hashed_names_match(self, name):
        assert FrontendFiles._HASHED.search(name)

    @pytest.mark.parametrize("name", ["volume.js", "style.css", "sw.js", "volume.3fa9c0d1b2e.js", "volume.3FA9C0D1B2E4.js", "x.3fa9c0d1b2e4.png"])
    def test_other_names_do_not(self, name):
        assert FrontendFiles._HASHED.search(name) is None

    def test_pages_are_revalidated(self, client):
        response = client.get("/index.html")
        assert response.status_code == 200
        assert response.headers["cache-control"] == "no-cache"

    def test_hashed_assets_are_cached_for_good(self, client):
        folder = Path(settings.FRONTEND_DIR)
        (folder / "app.3fa9c0d1b2e4.js").write_text("// x")
        (folder / "other.js").write_text("// y")
        assert client.get("/app.3fa9c0d1b2e4.js").headers["cache-control"] == "public, max-age=31536000, immutable"
        assert "immutable" not in client.get("/other.js").headers.get("cache-control", "")

    def test_the_service_worker_may_control_the_whole_origin(self, client):
        js = Path(settings.FRONTEND_DIR) / "js"
        js.mkdir(exist_ok=True)
        (js / "sw.js").write_text("// sw")
        response = client.get("/js/sw.js")
        assert response.status_code == 200
        assert response.headers["service-worker-allowed"] == "/"
        assert response.headers["cache-control"] == "no-cache"
        assert response.headers["content-type"].startswith("text/javascript")


def test_asset_statuses_the_ui_relies_on():
    assert {s.value for s in AssetStatus} == {"uploaded", "processing", "ready", "failed"}
