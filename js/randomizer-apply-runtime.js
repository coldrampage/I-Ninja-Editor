// Cooperative Apply helpers shared by the randomizers.
// The generators yield only between atomic chunks; the UI thread gets a paint
// opportunity between chunks while the Apply transaction remains reversible.

export function drainRandomizerApplySteps(iterator) {
  let next = iterator.next();
  while (!next.done) next = iterator.next();
  return next.value;
}

export async function runRandomizerApplySteps(iterator, {
  onProgress = () => {},
  shouldCancel = () => false,
  yieldTask = () => new Promise(resolve => setTimeout(resolve, 0))
} = {}) {
  let next = iterator.next();
  while (!next.done) {
    onProgress(next.value || {});
    await yieldTask();
    if (shouldCancel()) {
      const error = new Error('Apply cancelled. All changes from this randomizer batch were rolled back.');
      error.cancelled = true;
      // Throwing into the suspended generator enters its transaction catch
      // block, which restores its exact pre-Apply project snapshot.
      iterator.throw(error);
      throw error;
    }
    next = iterator.next();
  }
  return next.value;
}

export function createRandomizerApplyOverlay({ title, description, onCancel = () => {} } = {}) {
  if (typeof document === 'undefined' || !document.body) {
    return { update() {}, shouldCancel: () => false, close() {} };
  }
  let cancelled = false;
  const overlay = document.createElement('div');
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', title || 'Applying randomizer changes');
  overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(4,8,13,.78);backdrop-filter:blur(2px);font:14px system-ui,sans-serif;color:#e8edf2';

  const panel = document.createElement('div');
  panel.style.cssText = 'width:min(520px,100%);padding:20px;border:1px solid #506071;border-radius:10px;background:#141c25;box-shadow:0 18px 64px rgba(0,0,0,.5)';
  const heading = document.createElement('div');
  heading.textContent = title || 'Applying randomizer changes';
  heading.style.cssText = 'font-size:17px;font-weight:650;margin-bottom:5px';
  const detail = document.createElement('div');
  detail.textContent = description || 'Preparing a reversible project update…';
  detail.style.cssText = 'font-size:12px;color:#aebdca;line-height:1.5;margin-bottom:16px';
  const bar = document.createElement('progress');
  bar.max = 100;
  bar.value = 0;
  bar.style.cssText = 'width:100%;height:14px;display:block;accent-color:#56b4a9';
  const stage = document.createElement('div');
  stage.textContent = 'Preparing…';
  stage.style.cssText = 'min-height:34px;margin-top:10px;font-size:12px;color:#d5e0e9;line-height:1.45;overflow-wrap:anywhere';
  const footer = document.createElement('div');
  footer.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:16px';
  const locked = document.createElement('span');
  locked.textContent = 'Project editing is paused to protect the transaction.';
  locked.style.cssText = 'font-size:11px;color:#91a0ad;line-height:1.4';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.textContent = 'Cancel Apply';
  cancel.style.cssText = 'flex:none;border:1px solid #986d61;background:#382a29;color:#ffe4dc;border-radius:6px;padding:7px 12px;font:inherit;cursor:pointer';
  cancel.addEventListener('click', () => {
    if (cancelled) return;
    cancelled = true;
    try { onCancel(); } catch (_) { /* cancellation remains requested */ }
    cancel.disabled = true;
    cancel.textContent = 'Cancelling…';
    stage.textContent = 'Cancelling safely and restoring the project snapshot…';
  });
  footer.append(locked, cancel);
  panel.append(heading, detail, bar, stage, footer);
  overlay.append(panel);
  document.body.append(overlay);
  cancel.focus();

  return {
    update(progress = {}) {
      const total = Math.max(1, Number(progress.total) || 1);
      const current = Math.max(0, Number(progress.current) || 0);
      bar.value = Math.max(0, Math.min(100, Math.round(current / total * 100)));
      stage.textContent = (progress.stage || 'Working') + ' · ' + current.toLocaleString() + ' / ' + total.toLocaleString()
        + (progress.label ? ' · ' + progress.label : '');
    },
    shouldCancel: () => cancelled,
    close() { overlay.remove(); }
  };
}
