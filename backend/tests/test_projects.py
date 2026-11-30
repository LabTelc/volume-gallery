"""Projects: the API, and above all who sees what (app/access.py).

The rules: a project grant shows the project, its report and ALL its datasets; a grant on one dataset shows that
dataset only, never the project (not its report, not its other datasets, not even its id); share links follow the
same scoping (a project link: the project and its datasets; a dataset link: that dataset).
"""
import pytest

from app.config import settings
from app.models import (
    AssetStatus, Mesh, MeshAccess, PointCloud, PointCloudAccess, ProjectAccess, Volume, VolumeAccess,
)


def ids(response):
    assert response.status_code == 200, response.text
    return sorted(row["id"] for row in response.json())


@pytest.fixture
def world(db, make_project, make_volume, make_user):
    """Two projects. P holds a volume, a standalone mesh and a point cloud; Q holds one volume.

    Readers: `full` has a grant on P; `only_vol` has a grant on P's volume alone; `both` has both;
    `none` has nothing.
    """
    P, Q = make_project("proj-p"), make_project("proj-q")
    vol = make_volume("vol-p", project=P)
    mesh = Mesh(slug="mesh-p", title="M", status=AssetStatus.ready, project_id=P.id)
    pc = PointCloud(slug="pc-p", title="C", status=AssetStatus.ready, project_id=P.id)
    other = make_volume("vol-q", project=Q)
    db.add_all([mesh, pc])
    db.commit()
    for obj in (mesh, pc):
        db.refresh(obj)
    users = {name: make_user(name) for name in ("full", "only_vol", "both", "none")}
    db.add_all([
        ProjectAccess(project_id=P.id, user_id=users["full"].id),
        VolumeAccess(volume_id=vol.id, user_id=users["only_vol"].id),
        ProjectAccess(project_id=P.id, user_id=users["both"].id),
        VolumeAccess(volume_id=vol.id, user_id=users["both"].id),
    ])
    db.commit()
    return type("World", (), dict(P=P, Q=Q, vol=vol, mesh=mesh, pc=pc, other=other, **users))


class TestProjectApi:
    def test_editor_creates_with_a_slug_made_from_the_title(self, client, editor, auth):
        made = client.post("/api/projects", json={"title": "Skull scan 2026", "tags": ["Bone"]}, headers=auth(editor))
        assert made.status_code == 200, made.text
        body = made.json()
        assert body["slug"] == "skull-scan-2026" and body["tags"] == ["Bone"] and body["dataset_count"] == 0
        assert (settings.PROJECTS_DIR / "skull-scan-2026").is_dir()
        again = client.post("/api/projects", json={"title": "Skull scan 2026"}, headers=auth(editor)).json()
        assert again["slug"] == "skull-scan-2026-2"

    def test_explicit_slug_is_validated_and_unique(self, client, editor, auth, make_project):
        make_project("taken")
        assert client.post("/api/projects", json={"title": "x", "slug": "taken"}, headers=auth(editor)).status_code == 409
        assert client.post("/api/projects", json={"title": "x", "slug": "Bad Slug"}, headers=auth(editor)).status_code == 400
        assert client.post("/api/projects", json={"title": "  "}, headers=auth(editor)).status_code == 400

    def test_readers_cannot_create_edit_or_delete(self, client, reader, auth, make_project, db):
        project = make_project()
        db.add(ProjectAccess(project_id=project.id, user_id=reader.id))
        db.commit()
        assert client.post("/api/projects", json={"title": "x"}, headers=auth(reader)).status_code == 403
        assert client.patch(f"/api/projects/{project.id}", json={"title": "x"}, headers=auth(reader)).status_code == 403
        assert client.delete(f"/api/projects/{project.id}", headers=auth(reader)).status_code == 403

    def test_update_keeps_the_slug(self, client, editor, auth, make_project):
        project = make_project("keep-me")
        body = client.patch(f"/api/projects/{project.id}", json={"title": "New", "tags": ["a, b"]}, headers=auth(editor)).json()
        assert body["title"] == "New" and body["slug"] == "keep-me" and body["tags"] == ["a", "b"]

    def test_the_list_carries_the_datasets_and_leaves_out_a_meshs_volume_mesh(self, client, editor, auth, world, db):
        db.add(Mesh(slug="vol-p-mesh", title="made with the volume", volume_id=world.vol.id, project_id=world.P.id,
                    status=AssetStatus.ready))
        db.commit()
        listed = {p["slug"]: p for p in client.get("/api/projects", headers=auth(editor)).json()}
        assert sorted((d["type"], d["slug"]) for d in listed["proj-p"]["datasets"]) == [
            ("mesh", "mesh-p"), ("pointcloud", "pc-p"), ("volume", "vol-p")]
        assert listed["proj-p"]["dataset_count"] == 3 and listed["proj-q"]["dataset_count"] == 1

    def test_delete_is_refused_while_datasets_remain_unless_asked(self, client, editor, auth, world, db):
        q_id = world.Q.id  # (read now: the rows are gone later)
        refused = client.delete(f"/api/projects/{q_id}", headers=auth(editor))
        assert refused.status_code == 409 and "delete_datasets" in refused.json()["detail"]
        other_id = world.other.id  # (read now: the row is gone later)
        assert db.get(Volume, other_id) is not None
        done = client.delete(f"/api/projects/{q_id}", params={"delete_datasets": "true"}, headers=auth(editor))
        assert done.status_code == 200, done.text
        db.expire_all()  # the API worked in its own session
        assert db.get(Volume, other_id) is None
        assert not (settings.PROJECTS_DIR / "proj-q").exists() and not (settings.VOLUMES_DIR / "vol-q").exists()
        assert client.get(f"/api/projects/{q_id}", headers=auth(editor)).status_code == 404

    def test_an_empty_project_is_deleted_without_the_flag(self, client, editor, auth, make_project):
        project = make_project("empty")
        assert client.delete(f"/api/projects/{project.id}", headers=auth(editor)).status_code == 200
        assert not (settings.PROJECTS_DIR / "empty").exists()

    def test_deleting_a_dataset_leaves_the_project_and_its_report(self, client, editor, auth, world):
        client.put(f"/api/projects/{world.P.id}/report", json={"markdown": "stays"}, headers=auth(editor))
        assert client.delete(f"/api/volumes/{world.vol.id}", headers=auth(editor)).status_code == 200
        assert client.get(f"/api/projects/{world.P.id}/report", headers=auth(editor)).json()["markdown"] == "stays"

    def test_grants_are_listed_added_and_revoked_by_editors(self, client, editor, reader, auth, make_project):
        project = make_project()
        url = f"/api/projects/{project.id}/access"
        assert client.post(url, json={"user_id": reader.id}, headers=auth(reader)).status_code == 403
        assert client.post(url, json={"user_id": reader.id}, headers=auth(editor)).status_code == 200
        assert client.post(url, json={"user_id": reader.id}, headers=auth(editor)).status_code == 200  # idempotent
        assert [u["id"] for u in client.get(url, headers=auth(editor)).json()] == [reader.id]
        assert client.get(f"/api/projects/{project.id}", headers=auth(reader)).status_code == 200
        assert client.delete(f"{url}/{reader.id}", headers=auth(editor)).status_code == 200
        assert client.get(f"/api/projects/{project.id}", headers=auth(reader)).status_code == 404

    @pytest.mark.parametrize("path, fields", [
        ("/api/volumes", {"slug": "v1", "title": "V"}),
        ("/api/meshes", {"slug": "m1", "title": "M"}),
        ("/api/pointclouds", {"slug": "p1", "title": "P"}),
    ])
    def test_a_dataset_needs_a_project(self, client, editor, auth, path, fields):
        assert client.post(path, data=fields, headers=auth(editor)).status_code == 422


class TestWhoSeesTheProject:
    def test_projects_list(self, client, auth, world):
        assert ids(client.get("/api/projects", headers=auth(world.full))) == [world.P.id]
        assert ids(client.get("/api/projects", headers=auth(world.both))) == [world.P.id]
        assert ids(client.get("/api/projects", headers=auth(world.only_vol))) == []  # a dataset grant is not the project
        assert ids(client.get("/api/projects", headers=auth(world.none))) == []

    def test_a_dataset_only_user_is_refused_every_part_of_the_project(self, client, auth, world):
        headers = auth(world.only_vol)
        pid = world.P.id
        for path in (f"/api/projects/{pid}", f"/api/projects/{pid}/report", f"/api/projects/{pid}/attachments",
                     f"/api/projects/{pid}/thumbnail", f"/api/projects/{pid}/report/images/1"):
            assert client.get(path, headers=headers).status_code == 404, path
        assert client.get("/api/projects/9999", headers=headers).status_code == 404  # the same answer as for no such project

    def test_a_dataset_does_not_betray_its_project_to_a_dataset_only_user(self, client, auth, world):
        only = client.get(f"/api/volumes/{world.vol.id}", headers=auth(world.only_vol)).json()
        assert only["project_id"] is None and only["project_title"] is None
        listed = client.get("/api/volumes", headers=auth(world.only_vol)).json()
        assert [(v["id"], v["project_id"], v["project_title"]) for v in listed] == [(world.vol.id, None, None)]
        full = client.get(f"/api/volumes/{world.vol.id}", headers=auth(world.full)).json()
        assert full["project_id"] == world.P.id and full["project_title"] == world.P.title

    def test_a_project_grant_shows_all_its_datasets_and_only_them(self, client, auth, world):
        headers = auth(world.full)
        assert ids(client.get("/api/volumes", headers=headers)) == [world.vol.id]
        assert ids(client.get("/api/meshes", headers=headers)) == [world.mesh.id]
        assert ids(client.get("/api/pointclouds", headers=headers)) == [world.pc.id]
        assert client.get(f"/api/volumes/{world.other.id}", headers=headers).status_code == 404  # another project

    def test_a_dataset_grant_shows_that_dataset_only(self, client, auth, world):
        headers = auth(world.only_vol)
        assert ids(client.get("/api/volumes", headers=headers)) == [world.vol.id]
        assert ids(client.get("/api/meshes", headers=headers)) == []
        assert ids(client.get("/api/pointclouds", headers=headers)) == []

    def test_revoking_the_project_keeps_a_separate_dataset_grant(self, client, editor, auth, world):
        assert client.delete(f"/api/projects/{world.P.id}/access/{world.both.id}", headers=auth(editor)).status_code == 200
        assert client.get(f"/api/projects/{world.P.id}", headers=auth(world.both)).status_code == 404
        assert ids(client.get("/api/volumes", headers=auth(world.both))) == [world.vol.id]
        assert ids(client.get("/api/meshes", headers=auth(world.both))) == []

    def test_a_standalone_meshs_download_follows_the_project_grant(self, client, auth, world, db):
        url = f"/api/meshes/{world.mesh.id}/download-access-url"
        assert client.get(url, headers=auth(world.full)).status_code == 200  # the project includes its datasets
        db.add(MeshAccess(mesh_id=world.mesh.id, user_id=world.only_vol.id, can_download=False))
        db.commit()
        assert client.get(url, headers=auth(world.only_vol)).status_code == 403  # a view-only grant stays view-only

    def test_a_file_token_dies_with_the_project_grant(self, client, editor, auth, world):
        client.post(f"/api/projects/{world.P.id}/attachments", files={"file": ("a.txt", b"hello")}, headers=auth(editor))
        att = client.get(f"/api/projects/{world.P.id}/attachments", headers=auth(editor)).json()[0]
        link = client.get(f"/api/projects/{world.P.id}/attachments/{att['id']}/download-url", headers=auth(world.full)).json()["url"]
        assert client.get(link).status_code == 200
        client.delete(f"/api/projects/{world.P.id}/access/{world.full.id}", headers=auth(editor))
        assert client.get(link).status_code in (401, 403)

    def test_a_volume_token_survives_while_either_grant_remains(self, client, editor, auth, world, db):
        from app.access import file_token_grant_holds
        assert file_token_grant_holds(db, world.both, "sharded", world.vol.id)
        assert file_token_grant_holds(db, world.only_vol, "sharded", world.vol.id)
        assert file_token_grant_holds(db, world.full, "sharded", world.vol.id)
        assert not file_token_grant_holds(db, world.none, "sharded", world.vol.id)
        assert not file_token_grant_holds(db, world.only_vol, "project-attachment", world.P.id)
        assert not file_token_grant_holds(db, world.full, "sharded", world.other.id)


class TestShareScopes:
    def test_a_project_link_shows_the_project_and_all_its_datasets(self, client, auth, world, create_share, open_share):
        guest = open_share(create_share(world.P.id, asset_type="project")["code"])
        assert client.get(f"/api/projects/{world.P.id}", headers=guest).status_code == 200
        assert client.get(f"/api/projects/{world.P.id}/report", headers=guest).status_code == 200
        assert ids(client.get("/api/volumes", headers=guest)) == [world.vol.id]
        assert ids(client.get("/api/meshes", headers=guest)) == [world.mesh.id]
        assert ids(client.get("/api/pointclouds", headers=guest)) == [world.pc.id]
        assert [p["id"] for p in client.get("/api/projects", headers=guest).json()] == [world.P.id]

    def test_a_project_link_stops_at_its_project(self, client, auth, world, create_share, open_share):
        guest = open_share(create_share(world.P.id, asset_type="project")["code"])
        assert client.get(f"/api/projects/{world.Q.id}", headers=guest).status_code == 404
        assert client.get(f"/api/volumes/{world.other.id}", headers=guest).status_code == 404

    def test_a_dataset_link_shows_that_dataset_and_not_its_project(self, client, auth, world, create_share, open_share):
        guest = open_share(create_share(world.vol.id)["code"])
        assert ids(client.get("/api/volumes", headers=guest)) == [world.vol.id]
        assert ids(client.get("/api/meshes", headers=guest)) == []
        assert client.get(f"/api/projects/{world.P.id}", headers=guest).status_code == 404
        assert client.get(f"/api/projects/{world.P.id}/report", headers=guest).status_code == 404
        assert client.get("/api/projects", headers=guest).json() == []
        named = client.get(f"/api/volumes/{world.vol.id}", headers=guest).json()
        assert named["project_id"] is None

    def test_the_project_link_opens_the_project_page(self, client, world, create_share):
        share = create_share(world.P.id, asset_type="project")
        redirect = client.get(f"/s/{share['code']}", follow_redirects=False)
        assert redirect.status_code == 302 and redirect.headers["location"].startswith(f"/project.html?id={world.P.id}")

    def test_a_link_to_a_missing_project_is_refused(self, client, editor, auth):
        assert client.post("/api/shares", json={"asset_type": "project", "asset_id": 999}, headers=auth(editor)).status_code == 404


class TestUserDeletion:
    def test_removes_grants_and_personal_folders(self, client, admin, auth, world, db):
        from app.models import Folder, FolderItem
        client.post("/api/folders", json={"name": "mine"}, headers=auth(world.full))
        assert db.query(Folder).count() == 1
        assert client.delete(f"/api/users/{world.full.id}", headers=auth(admin)).status_code == 200
        assert db.query(Folder).count() == 0 and db.query(FolderItem).count() == 0
        assert db.query(ProjectAccess).filter(ProjectAccess.user_id == world.full.id).count() == 0
