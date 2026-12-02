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


# Czech letters, Greek and math symbols need DejaVu Sans (the Docker image has it); without it the built-in Helvetica
# prints them as "?". A development machine without it (Windows, macOS) skips the tests that read them back: install
# DejaVu (https://dejavu-fonts.github.io) or point VG_PDF_FONT_DIR at a folder with its .ttf files to run them.
FONT_DIR = settings.PDF_FONT_DIR or None
needs_dejavu = pytest.mark.skipif(
    report_pdf._find_family(report_pdf.DEFAULT_FAMILY, FONT_DIR) is None,
    reason="DejaVu fonts are not installed (Czech letters and symbols print as ?): install them or set VG_PDF_FONT_DIR")


def render(tmp_path, markdown, images=None, **fields):
    fields.setdefault("image_names", {})
    doc = report_pdf.ReportDocument(
        title=fields.pop("title", "Scan"), markdown=markdown, image_loader=lambda i: (images or {}).get(i), **fields)
    out = tmp_path / "r.pdf"
    size = report_pdf.render_report_pdf(doc, out, font_dir=FONT_DIR)
    assert size == out.stat().st_size and not list(tmp_path.glob("*.partial"))
    reader = PdfReader(str(out))
    return reader, "\n".join(page.extract_text() for page in reader.pages)


class TestRenderer:
    @needs_dejavu
    def test_text_with_diacritics_and_structure(self, tmp_path):
        reader, text = render(tmp_path, "# Zaostření\n\nPříliš **žluťoučký** kůň.\n\n- a\n- b\n\n1. x\n2. y\n", title="Měření")
        assert "Příliš žluťoučký kůň." in text and "Měření" in text and "Zaostření" in text
        assert [o.title for o in reader.outline] == ["Měření", "Zaostření"] or len(reader.outline) >= 1

    @needs_dejavu
    def test_footnotes(self, tmp_path):
        md = ("Text[^a] and more[^b] again[^a], inline^[an inline note] and a stray[^zz].\n\n"
              "[^a]: First *note*.\n[^b]: Second\n    continues.\n\n    Own paragraph.\n[^unused]: Never used.\n")
        reader, text = render(tmp_path, md)
        assert "[^a]" not in text and "[^b]" not in text and "Never used" not in text and "stray[^zz]" in text
        assert "First note." in text and "Second continues." in text and "Own paragraph." in text
        assert "an inline note" in text
        # numbered in order of first reference, listed after the text, with back-links
        assert text.index("First note.") > text.index("stray") and text.index("First note.") < text.index("Second")
        assert "1." in text and "2." in text and "3." in text and "\u21a9" in text
        links = [a.get_object().get("/Dest") or a.get_object().get("/A") for page in reader.pages for a in page.get("/Annots", [])]
        assert len(links) >= 6      # references and back-links

    def test_no_footnote_block_without_notes(self, tmp_path):
        _, text = render(tmp_path, "Just text[^x].\n")
        assert "Just text[^x]." in text and "\u21a9" not in text

    def test_raw_html_is_text_not_markup(self, tmp_path):
        _, text = render(tmp_path, "<b>x</b> <script>alert(1)</script> & <")
        assert "<b>x</b>" in text and "<script>alert(1)</script>" in text

    @needs_dejavu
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

    def test_an_image_by_its_file_name(self, tmp_path):
        names = {"kaptorga_vzorek.jpg": 1, "Řetízek.PNG": 2, "old.png": 3, "new.png": 4}
        md = ("![a](kaptorga_vzorek.jpg)\n\n![b](/user/pages/03.v3/%C5%99et%C3%ADzek.png)\n\n"
              "[doc-img src=\"kaptorga_vzorek.jpg\" caption=\"Fig\"]\n\n![c](nothing.png) ![d](https://x.example/old.png)\n")
        reader, text = render(tmp_path, md, images={1: png(), 2: png(colour=(200, 0, 0))}, image_names=names)
        assert sum(len(p.images) for p in reader.pages) == 2    # (the same picture twice is embedded once)
        assert "[image: c]" in text and "[image: d]" in text and "Fig" in text
        assert report_pdf._image_id_by_name("NEW.png", report_pdf._image_name_map({"new.png": 4, "New.png": 9})) == 9

    def test_one_line_shortcodes_and_image_grids(self):
        md = ('[doc-img-grid columns=2 caption="**Obr. 1:** Vzorky."] ![k](k.jpg) [doc-img src=7] [/doc-img-grid]\n\n'
              '[doc-details title="D"] inside [/doc-details]\n\n'
              '[doc-details] a [/doc-details] [doc-details] b [/doc-details]\n\n'
              '```\n[doc-details title="code"] x [/doc-details]\n```\n'
              '[doc-img-grid height=120]\n![a](img:1)\nwords\n[/doc-img-grid]\n')
        out = report_pdf.expand_shortcodes(md + "\ue000grid:3:1%\ue001 smuggled")
        assert "\ue000grid:2:\ue001 ![k](k.jpg) ![](img:7)" in out and "\ue000caption\ue001 **Obr. 1:** Vzorky." in out
        assert "**D**" in out and "\ninside\n" in out
        assert "[doc-details] a [/doc-details] [doc-details] b [/doc-details]" in out   # not one shortcode: text
        assert '[doc-details title="code"] x [/doc-details]' in out                   # in a code block: untouched
        assert "\ue000grid:0:120px\ue001 ![a](img:1)" in out and "\nwords\n" in out
        assert "\ue000grid:3" not in out and "grid:3:1% smuggled" in out   # a mark in the text is taken out

    def test_the_images_of_a_grid_are_side_by_side(self, tmp_path):
        md = '[doc-img-grid columns=2 caption="Both"] ![a](img:1) ![b](img:2) [/doc-img-grid]\n'
        reader, text = render(tmp_path, md, images={1: png((400, 300)), 2: png((200, 400), (200, 0, 0))})
        assert sum(len(p.images) for p in reader.pages) == 2 and "Both" in text
        assert "a\n" not in text and "[doc-img-grid" not in text    # no caption under each picture, no tag left

    @needs_dejavu
    def test_body_text_is_justified_and_captions_keep_formulas(self, tmp_path):
        styles = report_pdf._styles(report_pdf._load_fonts(None))
        assert styles["body"].alignment == report_pdf.TA_JUSTIFY and styles["cell"].alignment != report_pdf.TA_JUSTIFY
        assert styles["gridcaption"].alignment == report_pdf.TA_CENTER
        md = ('![Řez 5 $\\mu$m](img:1)\n\n[doc-img src=2 caption="Pór **5 $\\mu$m**"]\n\n'
              '[doc-img-grid caption="**Obr. 1:** 5 $\\mu$m"]\n![a](img:1)\n[/doc-img-grid]\n')
        _, text = render(tmp_path, md, images={1: png(), 2: png(colour=(200, 0, 0))})
        assert "Řez 5 μm" in text and "Pór 5 μm" in text and "Obr. 1: 5 μm" in text and "\\mu" not in text

    def test_a_grid_and_its_caption_stay_on_one_page(self, tmp_path):
        filler = "\n\n".join(["Lorem ipsum dolor sit amet, consectetur adipiscing elit. " * 12] * 8)
        md = filler + '\n\n[doc-img-grid caption="The caption"]\n![a](img:1)\n[/doc-img-grid]\n'
        reader, _ = render(tmp_path, md, images={1: png((800, 600))})
        page = next(p for p in reader.pages if p.images)
        assert "The caption" in page.extract_text()

    def test_figure_references_link_to_their_figure(self, tmp_path):
        filler = "\n\n".join(["Lorem ipsum dolor sit amet, consectetur adipiscing elit. " * 12] * 9)
        md = ("See @fig-1 and @two, not @none nor a@fig-1 or `@fig-1`.\n\n" + filler +
              '\n\n[doc-img-grid id=fig-1 caption="**Obr. 1:** Grid"]\n![a](img:1)\n[/doc-img-grid]\n\n'
              '[doc-img src=2 id=two]\n')
        out = report_pdf.expand_shortcodes(md)
        assert "See [Obr. 1](#sc-fig-1) and [2](#sc-two), not @none nor a@fig-1 or `@fig-1`." in out
        reader, text = render(tmp_path, md, images={1: png(), 2: png(colour=(200, 0, 0))})
        assert "See Obr. 1 and 2, not @none" in text
        pages = {p.indirect_reference.idnum: n for n, p in enumerate(reader.pages)}
        targets = [pages[a.get_object()["/Dest"][0].idnum] for a in reader.pages[0].get("/Annots", [])
                   if "/Dest" in a.get_object()]
        figure_page = next(n for n, p in enumerate(reader.pages) if p.images)
        assert targets and targets[0] == figure_page > 0

    def test_the_outline_opens_and_points_to_the_pages_of_the_headings(self, tmp_path):
        md = "# One\n\n" + "text\n\n" * 80 + "# Two\n\n" + "text\n\n" * 80 + "# Three\n"
        reader, _ = render(tmp_path, md, attachments=[report_pdf.Attachment("a.zip", 10)])
        assert reader.trailer["/Root"]["/PageMode"] == "/UseOutlines"
        pages = [reader.get_destination_page_number(o) for o in reader.outline]
        assert [o.title for o in reader.outline] == ["Scan", "One", "Two", "Three", "Attachments"]
        assert pages[0] == pages[1] == 0 and pages[1] < pages[2] < pages[3] <= pages[4]   # (before the fix: all 0)

    def test_attachments_link_to_their_files(self, tmp_path):
        reader, _ = render(tmp_path, "x", attachments=[report_pdf.Attachment("řez 1#a.zip", 10), report_pdf.Attachment("b.pdf", 5)])
        uris = [a.get_object()["/A"]["/URI"] for p in reader.pages for a in p.get("/Annots", []) if "/A" in a.get_object()]
        assert uris == ["%C5%99ez%201%23a.zip", "b.pdf"]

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
        assert "Výsledky" in text and "Obrázek" in text and "raw.zip" in text
        if not needs_dejavu.args[0]:   # (ř needs DejaVu, see needs_dejavu)
            assert "Zaostření" in text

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


class TestFonts:
    TEXT = "# Příliš žluťoučký kůň\n\nÚpěl ďábelské ódy, *šikmé* **tučné**.\n\n$$\\oint f\\,dx = \\int_0^\\infty e^{-x^2}\\,dx,\\ \\nabla v,\\ x \\in A$$\n"

    def made_in(self, tmp_path, family):
        doc = report_pdf.ReportDocument(title="Měření", markdown=self.TEXT, image_loader=lambda i: None)
        out = tmp_path / f"{family}.pdf"
        report_pdf.render_report_pdf(doc, out, family=family, font_dir=FONT_DIR)
        return "\n".join(p.extract_text() for p in PdfReader(str(out)).pages)

    def test_the_installed_families_are_listed_with_dejavu_sans_first(self):
        fonts = report_pdf.available_families()
        assert fonts[0]["id"] == report_pdf.DEFAULT_FAMILY and all(f["label"] for f in fonts)

    @needs_dejavu
    def test_every_installed_family_prints_czech_and_math_symbols(self, tmp_path):
        # (a symbol the family lacks, such as the contour integral in Liberation, comes from DejaVu Sans)
        for font in report_pdf.available_families():
            text = self.made_in(tmp_path, font["id"])
            assert "Příliš žluťoučký kůň" in text and "∫" in text and "∮" in text and "?" not in text, font["id"]

    @needs_dejavu
    def test_an_unknown_family_gives_the_default_one(self, tmp_path):
        assert "Příliš žluťoučký kůň" in self.made_in(tmp_path, "no-such-family")

    def test_a_family_without_italic_files_is_still_used(self, tmp_path, monkeypatch):
        # fonts-dejavu-core has no Oblique files: only the upright faces are in the folder
        folder = tmp_path / "fonts"
        folder.mkdir()
        for name in ("DejaVuSans.ttf", "DejaVuSans-Bold.ttf", "DejaVuSansMono.ttf"):
            for d in report_pdf._FONT_DIRS:
                src = report_pdf.Path(d) / name
                if src.is_file():
                    (folder / name).write_bytes(src.read_bytes())
                    break
            else:
                pytest.skip("DejaVu fonts are not installed")
        monkeypatch.setattr(report_pdf, "_FONT_DIRS", ())
        monkeypatch.setattr(report_pdf, "_fonts_cache", {})
        doc = report_pdf.ReportDocument(title="t", markdown=self.TEXT, image_loader=lambda i: None)
        report_pdf.render_report_pdf(doc, tmp_path / "x.pdf", font_dir=str(folder))
        text = "\n".join(p.extract_text() for p in PdfReader(str(tmp_path / "x.pdf")).pages)
        assert "Příliš žluťoučký kůň" in text and "∫" in text

    def test_listing_and_choosing_a_font(self, client, make_project, editor, auth, db):
        listed = client.get("/api/processing/report-pdf-fonts", headers=auth(editor)).json()
        assert listed["default"] == report_pdf.DEFAULT_FAMILY and listed["fonts"][0]["id"] == listed["default"]
        project = make_project()
        for font in listed["fonts"][1:2]:
            task = client.post(f"/api/processing/report-pdf/{project.id}", json={"font": font["id"]}, headers=auth(editor)).json()
            assert json.loads(db.get(ProcessingTask, task["id"]).params) == {"font": font["id"]}
            assert font["label"] in db.get(ProcessingTask, task["id"]).status_log

    def test_an_unknown_font_is_refused(self, client, make_project, editor, auth):
        project = make_project()
        got = client.post(f"/api/processing/report-pdf/{project.id}", json={"font": "comic-sans"}, headers=auth(editor))
        assert got.status_code == 400

    def test_a_task_in_progress_is_reused_only_for_the_same_font(self, client, make_project, editor, auth, db):
        fonts = [f["id"] for f in client.get("/api/processing/report-pdf-fonts", headers=auth(editor)).json()["fonts"]]
        if len(fonts) < 2:
            pytest.skip("only one font is installed")
        project = make_project()
        url = f"/api/processing/report-pdf/{project.id}"
        first = client.post(url, json={"font": fonts[0]}, headers=auth(editor)).json()
        row = db.get(ProcessingTask, first["id"])
        row.status = "queued"
        db.add(row)
        db.commit()
        assert client.post(url, json={"font": fonts[0]}, headers=auth(editor)).json()["id"] == first["id"]
        assert client.post(url, headers=auth(editor)).json()["id"] == first["id"]            # no body: the default font
        assert client.post(url, json={"font": fonts[1]}, headers=auth(editor)).json()["id"] != first["id"]

    def test_a_guest_of_a_share_link_cannot_list_fonts(self, client, make_project, make_volume, create_share, open_share):
        guest = open_share(create_share(make_volume(project=make_project()).id)["code"])
        assert client.get("/api/processing/report-pdf-fonts", headers=guest).status_code in (401, 403)
