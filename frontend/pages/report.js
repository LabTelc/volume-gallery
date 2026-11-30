// Old links: report.html?id=<volume id>. Reports belong to projects now, so this finds the volume's project and goes
// to its page; if the volume's project is not visible to the person (they were given the volume alone), to the
// volume's viewer instead.
import { api, requireLogin } from "../js/api.js";

await requireLogin();
const id = Number(new URLSearchParams(window.location.search).get("id"));
let target = "/index.html";
if (id) {
  try {
    const volume = await api.getVolume(id);
    target = volume.project_id ? `/project.html?id=${volume.project_id}` : `/viewers/volume.html?id=${id}`;
  } catch {
    /* not found / not allowed: the gallery */
  }
}
window.location.replace(target);
