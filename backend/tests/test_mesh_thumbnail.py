"""The thumbnail of a mesh: upload, read and delete it (these endpoints once lacked their imports and failed)."""
import io

from PIL import Image

from app.config import settings
from app.models import AssetStatus, Mesh


def png(size=(8, 6), colour=(30, 120, 200)) -> bytes:
    out = io.BytesIO()
    Image.new("RGB", size, colour).save(out, format="PNG")
    return out.getvalue()


def make_mesh(db, slug="mesh-a"):
    mesh = Mesh(slug=slug, title=slug.upper(), status=AssetStatus.ready)
    db.add(mesh)
    db.commit()
    db.refresh(mesh)
    (settings.MESHES_DIR / slug).mkdir(parents=True, exist_ok=True)
    return mesh


def test_a_mesh_thumbnail_is_uploaded_read_and_deleted(client, editor, auth, db):
    mesh = make_mesh(db)
    url = f"/api/meshes/{mesh.id}/thumbnail"
    assert client.get(url, headers=auth(editor)).status_code == 404

    uploaded = client.post(url, files={"thumbnail_file": ("t.png", png(), "image/png")}, headers=auth(editor))
    assert uploaded.status_code == 200, uploaded.text
    assert uploaded.json()["has_thumbnail"] is True

    shown = client.get(url, headers=auth(editor))
    assert shown.status_code == 200 and shown.headers["content-type"] == "image/png"
    assert shown.content.startswith(b"\x89PNG")

    deleted = client.delete(url, headers=auth(editor))
    assert deleted.status_code == 200 and deleted.json()["has_thumbnail"] is False
    assert client.get(url, headers=auth(editor)).status_code == 404


def test_a_thumbnail_that_is_not_an_image_is_refused(client, editor, auth, db):
    mesh = make_mesh(db)
    response = client.post(f"/api/meshes/{mesh.id}/thumbnail", files={"thumbnail_file": ("t.png", b"not a picture", "image/png")}, headers=auth(editor))
    assert response.status_code in (400, 415, 422)
