"""The PDF of a project's report: the renderer (helpers/report_pdf.py) and the processing task that uses it."""
import io
import json
from datetime import timedelta

import pytest
from PIL import Image
from pypdf import PdfReader

from app import processing
from app.config import settings
from app.helpers import report_pdf
from app.models import ProcessingTask, ProjectAccess, ProjectAttachment, ProjectImage, ProjectReport
from app.utils import get_utc_now


def png(size=(40, 30), colour=(30, 120, 200)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, colour).save(buf, "PNG")
    return buf.getvalue()


def render(tmp_path, markdown, images=None, **fields):
    doc = report_pdf.ReportDocument(
        title=fields.pop("title", "Scan"), markdown=markdown, image_loader=lambda i: (images or {}).get(i), **fields)
    out = tmp_path / "r.pdf"
    size = report_pdf.render_report_pdf(doc, out)
    assert size == out.stat().st_size and not list(tmp_path.glob("*.partial"))
    reader = PdfReader(str(out))
    return reader, "\n".join(page.extract_text() for page in reader.pages)


class TestRenderer:
    def test_text_with_diacritics_and_structure(self, tmp_path):
        reader, text = render(tmp_path, "# Zaostření\n\nPříliš **žluťoučký** kůň.\n\n- a\n- b\n\n1. x\n2. y\n", title="Měření")
        assert "Příliš žluťoučký kůň." in text and "Měření" in text and "Zaostření" in text
        assert [o.title for o in reader.outline] == ["Měření", "Zaostření"] or len(reader.outline) >= 1

    def test_raw_html_is_text_not_markup(self, tmp_path):
        _, text = render(tmp_path, "<b>x</b> <script>alert(1)</script> & <")
        assert "<b>x</b>" in text and "<script>alert(1)</script>" in text

    def test_formulas_become_readable_text(self, tmp_path):
        _, text = render(tmp_path, "Inline $\\alpha^2 + \\frac{a+b}{c}$, costs $5 and $6.\n\n$$\n\\sum_{i=1}^{n} x_i \\leq y\n$$\n")
        assert "α" in text and "(a+b)/c" in text and "∑" in text and "≤" in text and "costs $5 and $6" in text

    def test_a_table_and_code(self, tmp_path):
        _, text = render(tmp_path, "| A | B |\n|---|--:|\n| 1 | 2 |\n\n```\n" + "x" * 300 + "\n```\n")
        assert "A" in text and "B" in text and text.count("x") == 300   # a long line is wrapped, not cut

    def test_images_come_from_the_loader_only(self, tmp_path):
        reader, text = render(tmp_path, "![Blue](img:1)\n\n![gone](img:2) ![out](https://evil.example/a.png)",
                              images={1: png(), 3: b"not used"})
        assert "Blue" in text and "[image not available: gone]" in text and "[image: out]" in text
        assert sum(len(p.images) for p in reader.pages) == 1

    def test_a_file_that_is_not_an_image_is_a_missing_image(self, tmp_path):
        _, text = render(tmp_path, "![x](img:1)", images={1: b"GIF89a but not really"})
        assert "[image not available: x]" in text

    def test_a_huge_picture_is_scaled_down(self):
        data, w, h = report_pdf._prepare_image(png((5000, 100)))
        assert w == report_pdf.MAX_IMAGE_SIDE and h == 48

    def test_shortcodes(self, tmp_path):
        md = ('[doc-tabs]\n[doc-tab title="First"]\nBody [doc-badge label="New"] [doc-kbd key="Ctrl+C"]\n[/doc-tab]\n[/doc-tabs]\n\n'
              '[doc-steps]\n[doc-step]\nDo it\n[/doc-step]\n[/doc-steps]\n\n[doc-tabs]\nnever closed\n\n'
              'Code `[doc-badge label="stays"]` and [doc-tooltip tip="hint"]word[/doc-tooltip].\n')
        _, text = render(tmp_path, md)
        assert "First" in text and "[New]" in text and "Ctrl+C" in text and "Step 1" in text
        assert "[doc-tabs] never closed" in text and '[doc-badge label="stays"]' in text and "word (hint)" in text
        assert "[doc-tab " not in text.replace('[doc-tabs]', '')

    def test_metadata_and_attachments(self, tmp_path):
        _, text = render(tmp_path, "", description="About it", tags=["ct"], updated_by="erin",
                         attachments=[report_pdf.Attachment("raw.zip", 2048, "Raw data")])
        assert "About it" in text and "Tags: ct" in text and "erin" in text and "raw.zip (2.0 KB) – Raw data" in text
        assert "no text yet" in text

    def test_a_cancelled_render_leaves_nothing(self, tmp_path):
        def stop(done, total):
            if done >= 1:
                raise RuntimeError("stop")
        doc = report_pdf.ReportDocument(title="t", markdown="a\n\nb\n\nc")
        with pytest.raises(RuntimeError):
            report_pdf.render_report_pdf(doc, tmp_path / "r.pdf", progress=stop)
        assert list(tmp_path.iterdir()) == []

    def test_progress_ends_at_its_total(self, tmp_path):
        calls = []
        report_pdf.render_report_pdf(report_pdf.ReportDocument(title="t", markdown="a\n\nb"), tmp_path / "r.pdf",
                                     progress=lambda d, t: calls.append((d, t)))
        assert calls[0][0] == 0 and calls[-1][0] == calls[-1][1] and len({t for _, t in calls}) == 1


def ask(client, headers, project):
    return client.post(f"/api/processing/report-pdf/{project.id}", headers=headers)


def write_report(project, text):
    path = settings.PROJECTS_DIR / project.slug / "report" / "report.md"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


class TestReportPdfTask:
    def test_asked_made_and_downloaded(self, client, make_project, editor, auth, db):
        project = make_project(title="Zaostření", description="Popis", tags="ct,micro")
        write_report(project, "# Výsledky\n\nText s ![Obrázek](img:1).\n")
        image = ProjectImage(project_id=project.id, filename="a.png", stored_name="1__a.png", content_type="image/png", size=1)
        db.add(image)
        db.add(ProjectAttachment(project_id=project.id, filename="raw.zip", stored_name="1__raw.zip", size=10))
        db.commit()
        (settings.PROJECTS_DIR / project.slug / "report" / f"{image.id}__a.png").write_bytes(png())
        image.stored_name = f"{image.id}__a.png"
        db.add(image)
        db.commit()
        write_report(project, f"# Výsledky\n\nText s ![Obrázek](img:{image.id}).\n")

        task = ask(client, auth(editor), project).json()
        assert task["kind"] == "report_pdf" and task["project_id"] == project.id and task["volume_id"] == 0
        task = client.get(f"/api/processing/tasks/{task['id']}", headers=auth(editor)).json()
        assert task["status"] == "ready" and task["download_name"] == f"{project.slug}_report.pdf"
        path = settings.PROJECTS_DIR / project.slug / "exports" / f"t{task['id']}.pdf"
        assert path.is_file() and task["result_bytes"] == path.stat().st_size

        link = client.get(f"/api/processing/tasks/{task['id']}/download-url", headers=auth(editor)).json()
        got = client.get(link["url"])
        assert got.status_code == 200 and got.content.startswith(b"%PDF")
        assert f"{project.slug}_report.pdf" in got.headers["content-disposition"]
        text = "\n".join(p.extract_text() for p in PdfReader(io.BytesIO(got.content)).pages)
        assert "Zaostření" in text and "Výsledky" in text and "Obrázek" in text and "raw.zip" in text

    def test_a_task_in_progress_is_returned_instead_of_a_second_one(self, client, make_project, editor, auth, db):
        project = make_project()
        first = ask(client, auth(editor), project).json()
        row = db.get(ProcessingTask, first["id"])
        row.status = "queued"
        db.add(row)
        db.commit()
        assert ask(client, auth(editor), project).json()["id"] == first["id"]

    def test_a_finished_pdf_is_not_reused_because_the_report_may_have_changed(self, client, make_project, editor, auth):
        project = make_project()
        first = ask(client, auth(editor), project).json()
        assert ask(client, auth(editor), project).json()["id"] != first["id"]

    def test_who_may_ask(self, client, make_project, reader, reader2, auth, db):
        project = make_project()
        assert ask(client, auth(reader), project).status_code == 404       # cannot see the project
        db.add(ProjectAccess(project_id=project.id, user_id=reader.id))
        db.commit()
        task = ask(client, auth(reader), project).json()
        assert task["created_by_name"] is None
        link = client.get(f"/api/processing/tasks/{task['id']}/download-url", headers=auth(reader))
        assert link.status_code == 200 and client.get(link.json()["url"]).status_code == 200
        # somebody else sees neither the task nor its result
        assert client.get(f"/api/processing/tasks/{task['id']}", headers=auth(reader2)).status_code == 404
        assert client.get("/api/processing/tasks", headers=auth(reader2)).json() == []
        assert client.get(f"/api/processing/tasks/{task['id']}/download-url", headers=auth(reader2)).status_code == 404

    def test_a_link_stops_working_when_the_grant_is_taken_away(self, client, make_project, reader, auth, db):
        project = make_project()
        db.add(ProjectAccess(project_id=project.id, user_id=reader.id))
        db.commit()
        task = ask(client, auth(reader), project).json()
        url = client.get(f"/api/processing/tasks/{task['id']}/download-url", headers=auth(reader)).json()["url"]
        db.query(ProjectAccess).delete()
        db.commit()
        assert client.get(url).status_code == 403

    def test_a_token_for_a_volume_does_not_open_a_project_result(self, client, make_project, make_volume, editor, auth):
        project, volume = make_project(), make_volume()
        task = ask(client, auth(editor), project).json()
        from app.security import create_file_token
        token = create_file_token(subject="x", asset_id=project.id, kind="task-result")
        assert client.get(f"/api/processing/tasks/{task['id']}/file/{token}").status_code == 403
        del volume

    def test_a_guest_of_a_share_link_cannot_ask(self, client, make_project, make_volume, create_share, open_share):
        project = make_project()
        volume = make_volume(project=project)
        guest = open_share(create_share(volume.id)["code"])
        assert client.post(f"/api/processing/report-pdf/{project.id}", headers=guest).status_code in (401, 403)

    def test_retention_and_deleting(self, client, make_project, editor, auth, db):
        project = make_project()
        task = ask(client, auth(editor), project).json()
        path = settings.PROJECTS_DIR / project.slug / "exports" / f"t{task['id']}.pdf"
        assert path.is_file()
        row = db.get(ProcessingTask, task["id"])
        row.expires_at = get_utc_now() - timedelta(minutes=1)
        db.add(row)
        db.commit()
        assert processing.cleanup_expired() == 1 and not path.exists()
        assert client.get(f"/api/processing/tasks/{task['id']}/download-url", headers=auth(editor)).status_code == 410
        second = ask(client, auth(editor), project).json()
        assert client.delete(f"/api/processing/tasks/{second['id']}", headers=auth(editor)).status_code == 200
        assert not list((settings.PROJECTS_DIR / project.slug / "exports").glob("*.pdf"))

    def test_files_no_task_owns_are_swept_from_projects_too(self, make_project):
        import os, time
        project = make_project()
        folder = settings.PROJECTS_DIR / project.slug / "exports"
        folder.mkdir()
        stale = folder / "t99.pdf"
        stale.write_bytes(b"x")
        os.utime(stale, (time.time() - 7200, time.time() - 7200))
        processing.cleanup_expired()
        assert not stale.exists()

    def test_an_image_of_another_project_is_not_printed(self, client, make_project, editor, auth, db):
        mine, other = make_project("proj-a"), make_project("proj-b")
        image = ProjectImage(project_id=other.id, filename="a.png", stored_name="", content_type="image/png", size=1)
        db.add(image)
        db.commit()
        image.stored_name = f"{image.id}__a.png"
        db.add(image)
        db.commit()
        (settings.PROJECTS_DIR / "proj-b" / "report").mkdir(parents=True)
        (settings.PROJECTS_DIR / "proj-b" / "report" / image.stored_name).write_bytes(png())
        write_report(mine, f"![secret](img:{image.id})")
        task = ask(client, auth(editor), mine).json()
        got = client.get(client.get(f"/api/processing/tasks/{task['id']}/download-url", headers=auth(editor)).json()["url"])
        reader = PdfReader(io.BytesIO(got.content))
        assert sum(len(p.images) for p in reader.pages) == 0

    def test_deleting_the_project_deletes_its_tasks(self, client, make_project, editor, auth, db):
        project = make_project()
        ask(client, auth(editor), project)
        assert client.delete(f"/api/projects/{project.id}", headers=auth(editor)).status_code == 200
        assert db.query(ProcessingTask).count() == 0

    def test_a_project_that_vanished_fails_the_task(self, make_project, db):
        project = make_project()
        task = ProcessingTask(kind=processing.KIND_REPORT_PDF, project_id=project.id, project_slug=project.slug)
        db.add(task)
        db.delete(project)
        db.commit()
        processing.run_task(task.id)
        db.expire_all()
        row = db.get(ProcessingTask, task.id)
        assert row.status == "failed" and "no longer exists" in row.status_log
