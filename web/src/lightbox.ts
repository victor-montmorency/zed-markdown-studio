/** Full-screen zoom lightbox for images and rendered Mermaid diagrams. */

export function lightbox(root: HTMLElement) {
  const dialog = document.createElement("dialog");
  dialog.id = "lightbox";
  dialog.setAttribute("aria-label", "Image preview");

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "lightbox-close";
  closeBtn.setAttribute("aria-label", "Close preview");
  closeBtn.textContent = "×";

  const stage = document.createElement("div");
  stage.className = "lightbox-stage";

  const caption = document.createElement("p");
  caption.className = "lightbox-caption";

  dialog.append(closeBtn, stage, caption);
  document.body.append(dialog);

  const close = () => {
    if (dialog.open) dialog.close();
  };

  closeBtn.addEventListener("click", close);
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) close();
  });

  function showImage(img: HTMLImageElement) {
    stage.replaceChildren();
    const copy = document.createElement("img");
    copy.src = img.currentSrc || img.src;
    copy.alt = img.alt;
    stage.append(copy);
    const dims = img.naturalWidth && img.naturalHeight ? `${img.naturalWidth} × ${img.naturalHeight}` : "";
    const label = [img.alt, dims].filter(Boolean).join(" · ");
    caption.textContent = label;
    caption.hidden = !label;
    dialog.showModal();
  }

  function showSvg(svg: SVGSVGElement) {
    stage.replaceChildren();
    const copy = svg.cloneNode(true) as SVGSVGElement;
    copy.removeAttribute("id");
    copy.style.maxWidth = "100%";
    copy.style.maxHeight = "85vh";
    copy.style.height = "auto";
    stage.append(copy);
    caption.textContent = "Diagram preview";
    caption.hidden = false;
    dialog.showModal();
  }

  root.addEventListener("dblclick", (event) => {
    if (!(event.target instanceof Element)) return;
    const img = event.target.closest(".ProseMirror img");
    if (img instanceof HTMLImageElement) {
      event.preventDefault();
      showImage(img);
      return;
    }
    const svg = event.target.closest(".preview svg");
    if (svg instanceof SVGSVGElement) {
      event.preventDefault();
      showSvg(svg);
    }
  });
}
