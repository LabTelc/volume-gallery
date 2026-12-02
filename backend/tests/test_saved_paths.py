"""Saved paths (camera paths, turntables, slice sweeps): in the database, private to their maker unless made public,
linked with ?play=<id>, short /s/ links for editors that are disabled when the path is deleted. Same rules as the
bookmarks (see TestBookmarks in test_bookmarks_uploads_static.py)."""
import pytest
from sqlmodel import select

from app.config import settings
from app.models import AnimationPath, AuditEvent, Role, ShareLink, VolumeAccess
from tests.test_bookmarks_uploads_static import older_link

SPEC = {"kind": "turntable", "duration": 12, "angle": 180}


def paths_url(volume_id):
    return f"/api/volumes/{volume_id}/paths"


@pytest.fixture
def grant(db):
    def _grant(volume, *users):
        for user in users:
            db.add(VolumeAccess(user_id=user.id, volume_id=volume.id))
        db.commit()
    return _grant


@pytest.fixture
def make(client, auth):
    def _make(who, volume, name="Orbit", spec=None, expect=200, **extra):
        response = client.post(paths_url(volume.id), json={"name": name, "spec": SPEC if spec is None else spec, **extra}, headers=auth(who))
        assert response.status_code == expect, response.text
        return response.json()
    return _make


class TestSavedPaths:
    def names(self, client, who, auth, volume):
        return [p["name"] for p in client.get(paths_url(volume.id), headers=auth(who)).json()]

    def test_every_account_with_access_can_save_paths(self, editor, reader, make, make_volume, grant):
        volume = make_volume()
        make(reader, volume, expect=404)                     # no grant, no volume
        grant(volume, reader)
        created = make(reader, volume)
        assert created["mine"] and created["can_edit"] and created["is_public"] is False
        assert created["created_by_name"] == reader.username and created["spec"]["kind"] == "turntable"
        assert make(editor, volume)["mine"]

    def test_a_guest_cannot_save_paths(self, client, make_volume, create_share, open_share):
        volume = make_volume()
        guest = open_share(create_share(volume.id)["code"])
        assert client.post(paths_url(volume.id), json={"name": "x", "spec": SPEC}, headers=guest).status_code == 403

    def test_private_paths_are_seen_only_by_their_owner(self, client, editor, reader, reader2, admin, auth, make, make_volume, grant):
        volume = make_volume()
        grant(volume, reader, reader2)
        mine = make(reader, volume, "mine")
        assert self.names(client, reader, auth, volume) == ["mine"]
        for other in (editor, admin, reader2):
            assert self.names(client, other, auth, volume) == []
            assert client.get(f"{paths_url(volume.id)}/{mine['id']}", headers=auth(other)).status_code == 404

    def test_public_paths_are_seen_by_everybody_who_sees_the_volume_guests_included(
        self, client, editor, reader, auth, make, make_volume, grant, create_share, open_share
    ):
        volume = make_volume()
        grant(volume, reader)
        make(editor, volume, "private")
        public = make(editor, volume, "public", is_public=True)
        assert self.names(client, reader, auth, volume) == ["public"]
        seen = client.get(f"{paths_url(volume.id)}/{public['id']}", headers=auth(reader)).json()
        assert seen["mine"] is False and seen["can_edit"] is False and seen["created_by_name"] == editor.username
        guest = open_share(create_share(volume.id)["code"])
        assert [p["name"] for p in client.get(paths_url(volume.id), headers=guest).json()] == ["public"]

    def test_only_the_owner_changes_a_path(self, client, editor, reader, auth, make, make_volume, grant):
        volume = make_volume()
        grant(volume, reader)
        url = f"{paths_url(volume.id)}/{make(editor, volume, is_public=True)['id']}"
        assert client.put(url, json={"name": "x", "spec": SPEC}, headers=auth(reader)).status_code == 403
        assert client.patch(url, json={"is_public": False}, headers=auth(reader)).status_code == 403
        assert client.delete(url, headers=auth(reader)).status_code == 403

    def test_update_keeps_the_visibility_unless_given_and_patch_does_not_resend_the_path(self, client, editor, auth, make, make_volume):
        volume = make_volume()
        url = f"{paths_url(volume.id)}/{make(editor, volume, is_public=True)['id']}"
        updated = client.put(url, json={"name": "Renamed", "spec": {"kind": "slices", "axis": "xy", "to_index": 5}}, headers=auth(editor)).json()
        assert updated["spec"]["kind"] == "slices" and updated["is_public"] is True
        patched = client.patch(url, json={"is_public": False}, headers=auth(editor)).json()
        assert patched["is_public"] is False and patched["spec"]["kind"] == "slices" and patched["name"] == "Renamed"
        assert client.patch(url, json={"name": " "}, headers=auth(editor)).status_code == 400

    def test_an_admin_looks_after_public_paths_but_cannot_touch_private_ones(self, client, editor, admin, auth, make, make_volume):
        volume = make_volume()
        private, public = make(editor, volume, "private"), make(editor, volume, "public", is_public=True)
        assert client.delete(f"{paths_url(volume.id)}/{private['id']}", headers=auth(admin)).status_code == 404
        assert client.delete(f"{paths_url(volume.id)}/{public['id']}", headers=auth(admin)).status_code == 200

    def test_a_path_without_an_owner_is_public_and_looked_after_by_staff(self, client, editor, reader, auth, make_volume, grant, db):
        volume = make_volume()
        grant(volume, reader)
        row = AnimationPath(volume_id=volume.id, name="old", spec='{"kind": "turntable"}', is_public=True)
        db.add(row)
        db.commit()
        url = f"{paths_url(volume.id)}/{row.id}"
        assert client.get(url, headers=auth(reader)).json()["can_edit"] is False
        assert client.get(url, headers=auth(editor)).json()["can_edit"] is True

    def test_a_path_cannot_be_reached_through_another_volume(self, client, editor, auth, make, make_volume):
        a, b = make_volume("vol-a"), make_volume("vol-b")
        created = make(editor, a, is_public=True)
        url = f"{paths_url(b.id)}/{created['id']}"
        assert client.get(url, headers=auth(editor)).status_code == 404
        assert client.delete(url, headers=auth(editor)).status_code == 404

    def test_the_limit_comes_from_the_settings(self, editor, reader, make, make_volume, grant, monkeypatch):
        volume = make_volume()
        grant(volume, reader)
        monkeypatch.setattr(settings, "MAX_PATHS_PER_USER", 2)
        make(editor, volume, "a"); make(editor, volume, "b")
        assert "at most 2" in make(editor, volume, "c", expect=400)["detail"]
        make(reader, volume)                         # each user's own
        make(editor, make_volume("vol-b"))           # and each volume's
        monkeypatch.setattr(settings, "MAX_PATHS_PER_USER", 0)   # 0 = no limit
        make(editor, volume, "c")

    @pytest.mark.parametrize("spec", [
        {}, {"kind": "flight"}, {"kind": "turntable", "duration": 0}, {"kind": "turntable", "turn_axis": "w"},
        {"kind": "path", "keys": [{"at": 0.5}, {}]},
    ])
    def test_invalid_specs_are_refused(self, editor, make, make_volume, spec):
        make(editor, make_volume(), spec=spec, expect=422)

    def test_names(self, editor, make, make_volume):
        volume = make_volume()
        assert make(editor, volume, "  a   b ")["name"] == "a b"
        make(editor, volume, "  ", expect=400)
        make(editor, volume, "x" * 81, expect=400)

    def test_deleting_the_volume_deletes_its_paths(self, client, editor, auth, make, make_volume, db):
        volume = make_volume()
        make(editor, volume)
        client.delete(f"/api/volumes/{volume.id}", headers=auth(editor))
        assert db.exec(select(AnimationPath)).all() == []


class TestPathShortLinks:
    def test_an_editor_links_to_a_path_and_the_guest_plays_it_even_though_it_is_private(
        self, client, editor, auth, make, make_volume, create_share, open_share
    ):
        volume = make_volume()
        private = make(editor, volume, "private")
        share = create_share(volume.id, view_query=f"play={private['id']}")
        assert f"play={private['id']}" in client.get(f"/s/{share['code']}", follow_redirects=False).headers["location"]
        guest = open_share(share["code"])
        assert client.get(f"{paths_url(volume.id)}/{private['id']}", headers=guest).status_code == 200
        other = make(editor, volume, "other")
        assert client.get(f"{paths_url(volume.id)}/{other['id']}", headers=guest).status_code == 404

    def test_a_link_cannot_reach_a_path_of_another_volume(self, client, editor, make, make_volume, create_share, open_share):
        a, b = make_volume("vol-a"), make_volume("vol-b")
        secret = make(editor, b, "secret")
        guest = open_share(create_share(a.id, view_query=f"play={secret['id']}")["code"])
        assert client.get(f"{paths_url(b.id)}/{secret['id']}", headers=guest).status_code == 404
        assert client.get(f"{paths_url(a.id)}/{secret['id']}", headers=guest).status_code == 404

    def test_a_private_path_of_somebody_else_cannot_be_linked(self, client, auth, make, make_user, make_volume, create_share):
        volume = make_volume()
        other = make_user("eve-editor", Role.editor)
        theirs = make(other, volume, "theirs")
        create_share(volume.id, view_query=f"play={theirs['id']}", expect=403)
        client.patch(f"{paths_url(volume.id)}/{theirs['id']}", json={"is_public": True}, headers=auth(other))
        create_share(volume.id, view_query=f"play={theirs['id']}")

    def test_a_path_has_one_short_link_at_most(self, client, editor, auth, make, make_volume, create_share):
        volume = make_volume()
        created = make(editor, volume)
        share = create_share(volume.id, view_query=f"play={created['id']}&bookmark=999999", code="orbit-link")  # (another thing in the query does not matter)
        assert "/s/orbit-link" in create_share(volume.id, view_query=f"play={created['id']}", expect=409)["detail"]
        seen = client.get(f"{paths_url(volume.id)}/{created['id']}", headers=auth(editor)).json()
        assert seen["short_links"] == 1 and seen["short_link"]["code"] == "orbit-link" and seen["short_link"]["id"] == share["id"]
        client.delete(f"/api/shares/{share['id']}", headers=auth(editor))
        create_share(volume.id, view_query=f"play={created['id']}")

    def test_the_path_counts_its_working_short_links(self, client, editor, auth, make, make_volume, create_share, db):
        volume = make_volume()
        created = make(editor, volume)
        query = f"play={created['id']}"
        codes = [create_share(volume.id, view_query=query)["code"]] + [older_link(db, volume.id, query, f"old-{i}") for i in range(3)]
        link = db.exec(select(ShareLink).where(ShareLink.code == codes[0])).one()
        link.revoked = True
        db.add(link)
        db.commit()
        seen = client.get(f"{paths_url(volume.id)}/{created['id']}", headers=auth(editor)).json()
        assert seen["short_links"] == 3 and seen["short_link"]["code"].startswith("old-")
        assert client.get(paths_url(volume.id), headers=auth(editor)).json()[0]["short_links"] == 3

    def test_deleting_a_path_disables_its_links_and_only_its_links(self, client, editor, auth, make, make_volume, create_share, db):
        volume = make_volume()
        created, other = make(editor, volume, "one"), make(editor, volume, "two")
        codes = [create_share(volume.id, view_query=f"play={created['id']}")["code"], older_link(db, volume.id, f"play={created['id']}", "old-1")]
        kept = create_share(volume.id, view_query=f"play={other['id']}")["code"]
        # a bookmark and a path have separate ids: a link to bookmark N must not go with path N
        bookmark_link = create_share(volume.id, view_query=f"bookmark={created['id']}")["code"]
        response = client.delete(f"{paths_url(volume.id)}/{created['id']}", headers=auth(editor))
        assert response.json() == {"ok": True, "revoked_links": 2}
        for code in codes:
            assert client.get(f"/s/{code}", follow_redirects=False).status_code != 302
        for code in (kept, bookmark_link):
            assert client.get(f"/s/{code}", follow_redirects=False).status_code == 302
        event = db.exec(select(AuditEvent).where(AuditEvent.action == "share.revoke")).all()
        assert sorted(e.target_name for e in event) == sorted(codes) and all("path deleted" in e.detail for e in event)

    def test_readers_cannot_make_short_links(self, client, reader, auth, make, make_volume, grant):
        volume = make_volume()
        grant(volume, reader)
        mine = make(reader, volume)
        body = {"asset_type": "volume", "asset_id": volume.id, "view_query": f"play={mine['id']}"}
        assert client.post("/api/shares", json=body, headers=auth(reader)).status_code == 403


class TestLegacyPaths:
    def test_paths_that_exist_when_the_column_is_added_become_public(self, db):
        from sqlalchemy import text
        from app.database import _add_missing_columns, engine
        with engine.begin() as conn:
            conn.execute(text("DROP TABLE animationpath"))
            conn.execute(text(
                "CREATE TABLE animationpath (id INTEGER PRIMARY KEY, volume_id INTEGER, name VARCHAR, spec VARCHAR, "
                "created_by INTEGER, created_at DATETIME, updated_at DATETIME)"
            ))
            conn.execute(text("INSERT INTO animationpath (id, volume_id, name, spec) VALUES (1, 1, 'old', '{}')"))
        _add_missing_columns()
        with engine.begin() as conn:
            assert conn.execute(text("SELECT is_public FROM animationpath WHERE id = 1")).scalar() == 1
