// nano-pm — client-side drag/resize/dep-handle/rubber-band glue.
// Datastar drives almost everything; this module only handles the live mouse
// gestures that would feel laggy through round-tripped HTML. On mouseup, the
// chosen result is sent to the server via @post — the server commits, runs
// auto-cascade, and returns the patched chart fragment.

(() => {
  "use strict";

  const ONE_DAY = 86400000;
  function chartScroll() { return document.getElementById('grid-scroll'); }
  function pxPerDay() { return parseFloat(chartScroll().dataset.pxPerDay); }
  function chartStartDate() {
    const [y, m, d] = chartScroll().dataset.chartStart.split('-').map(Number);
    return new Date(y, m - 1, d);
  }
  function fmt(d) {
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${d.getFullYear()}-${m}-${dd}`;
  }
  function displayDate(iso) {
    return iso.split('-').reverse().join('.');
  }
  function addDays(d, n) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  }
  function csrfToken() {
    return document.querySelector('meta[name="csrf-token"]')?.content ||
      document.querySelector('[name=csrfmiddlewaretoken]')?.value || '';
  }
  // Drag-gesture commits (move/resize/dep-add/rubber-band/milestone-move) are
  // dispatched as custom events. The app shell forwards these to Datastar's
  // @post with the command data as JSON payload, and Datastar applies the SSE
  // response. Keeps SSE handling on Datastar instead of hand-parsed in JS.
  function commit(url, data) {
    window.dispatchEvent(new CustomEvent('nano-commit', {
      detail: { url, data },
    }));
  }

  // Popover-open helpers dispatch a nano-fetch event; the bridge in the
  // gantt template forwards to Datastar's @get(url).
  function fetchInto(url) {
    window.dispatchEvent(new CustomEvent('nano-fetch', {
      detail: { url },
    }));
  }

  // Orthogonal arrow routing — mirrors chart_view.build_chart_vm: a forward
  // flow uses M + 3 Ls (right stub → vertical → left to target); a backward
  // flow (target before source) detours through a horizontal lane.
  const ARROW_STUB = 8;
  function routeArrow(sx, sy, tx, ty) {
    if (sx + ARROW_STUB <= tx) {
      return `M ${sx} ${sy} L ${sx + ARROW_STUB} ${sy} L ${sx + ARROW_STUB} ${ty} L ${tx} ${ty}`;
    }
    const dy = ty > sy ? 14 : -14;
    return (
      `M ${sx} ${sy} L ${sx + ARROW_STUB} ${sy} L ${sx + ARROW_STUB} ${sy + dy} ` +
      `L ${tx - ARROW_STUB} ${sy + dy} L ${tx - ARROW_STUB} ${ty} L ${tx} ${ty}`
    );
  }

  // ---------------------------------------------------------------------- //
  // Selection (purely client-side; survives SSE re-renders via MutationObserver) //
  // ---------------------------------------------------------------------- //
  const selectedTaskIds = new Set();
  function applySelection() {
    document.querySelectorAll('.bar.selected').forEach(b => b.classList.remove('selected'));
    for (const id of selectedTaskIds) {
      const el = document.getElementById(`bar-${id}`);
      if (el) el.classList.add('selected');
    }
  }
  function toggleSelection(taskId) {
    if (selectedTaskIds.has(taskId)) selectedTaskIds.delete(taskId);
    else selectedTaskIds.add(taskId);
    applySelection();
  }
  function clearSelection() {
    if (selectedTaskIds.size === 0) return;
    selectedTaskIds.clear();
    applySelection();
  }

  // ---------------------------------------------------------------------- //
  // Bar move (drag the bar body)                                           //
  // ---------------------------------------------------------------------- //
  // A direct task change that ends a task after its milestone pushes the
  // milestone out. If that milestone only moves with a reason, ask first;
  // the reason travels with the task change. Returns true when it prompted.
  function promptForPushedMilestone(bars, newEnds, send, restore) {
    const index = bars.findIndex((bar, i) => bar.dataset.milestoneGuarded === 'true'
      && newEnds[i] > bar.dataset.milestoneDate);
    if (index < 0) return false;
    const bar = bars[index];
    const latest = newEnds
      .filter((end, i) => bars[i].dataset.milestoneId === bar.dataset.milestoneId)
      .sort().at(-1);
    showMilestoneMovePrompt({
      milestoneId: bar.dataset.milestoneId,
      title: bar.dataset.milestoneTitle || '',
      originalDate: bar.dataset.milestoneDate,
      newDate: latest,
      requireReason: true,
      restore,
      onConfirm: reason => send(reason),
    });
    return true;
  }

  function parseDate(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(y, m - 1, d);
  }

  // The task drawer asks for a reason before a save that pushes a guarded
  // milestone; the confirmed reason is submitted with the form.
  function taskFormReady(form) {
    if (form.dataset.reasonConfirmed === 'true') {
      delete form.dataset.reasonConfirmed;
      return true;
    }
    // A task leaving its project leaves its milestone, so nothing is pushed.
    const project = form.elements.project_id?.value;
    if (project && project !== form.dataset.projectId) return true;
    const option = form.querySelector('#task-milestone-select option:checked');
    const end = form.elements.end?.value;
    if (!option?.value || option.dataset.guarded !== 'true' || !end || end <= option.dataset.date) return true;
    showMilestoneMovePrompt({
      milestoneId: option.value,
      title: option.textContent.trim(),
      originalDate: option.dataset.date,
      newDate: end,
      requireReason: true,
      onConfirm: reason => {
        form.elements.reason.value = reason;
        form.dataset.reasonConfirmed = 'true';
        form.requestSubmit();
      },
    });
    return false;
  }

  function barMouseDown(evt, taskId) {
    if (evt.button !== 0) return;
    // Don't move if mousedown landed on a child handle.
    if (evt.target.classList.contains('resize-handle')
     || evt.target.classList.contains('dep-handle')) return;
    // Shift-click toggles the bar in/out of the selection. No drag, no popover.
    if (evt.shiftKey) {
      evt.preventDefault();
      evt.stopPropagation();
      toggleSelection(taskId);
      return;
    }
    evt.preventDefault();
    const bar = evt.currentTarget;
    const startX = evt.clientX;
    const ppd = pxPerDay();
    const cs = chartStartDate();
    const origStart = bar.dataset.start;
    const [sy, sm, sd] = origStart.split('-').map(Number);
    const startDate = new Date(sy, sm - 1, sd);

    // If the grabbed bar is part of a multi-selection, drag the whole set.
    const isMulti = selectedTaskIds.has(taskId) && selectedTaskIds.size > 1;
    const dragIds = isMulti ? Array.from(selectedTaskIds) : [taskId];
    const dragSet = new Set(dragIds);
    const dragBars = dragIds
      .map(id => document.getElementById(`bar-${id}`))
      .filter(b => b);
    const origLefts = new Map(dragBars.map(b => [b, parseFloat(b.style.left)]));
    dragBars.forEach(b => b.classList.add('dragging'));

    // Snapshot every dep arrow that touches the drag set so we can re-route
    // it live during the gesture. Parsing the existing `d` is cheaper than
    // recomputing bar y-centers (the y values don't change on a horizontal
    // drag — only x does), and keeps this code from duplicating the row-
    // layout arithmetic in chart_view.py.
    const arrowState = [];
    document.querySelectorAll('#arrows .hit[data-dep]').forEach(hit => {
      const [fromId, toId] = hit.dataset.dep.split('-').map(Number);
      if (!dragSet.has(fromId) && !dragSet.has(toId)) return;
      const nums = (hit.getAttribute('d') || '').match(/-?\d+(?:\.\d+)?/g);
      if (!nums || nums.length < 4) return;
      const visPath = hit.nextElementSibling;
      arrowState.push({
        fromId, toId,
        origSx: parseFloat(nums[0]), sy: parseFloat(nums[1]),
        origTx: parseFloat(nums[nums.length - 2]), ty: parseFloat(nums[nums.length - 1]),
        hitPath: hit, visPath,
      });
    });

    let moved = false;
    function onMove(ev) {
      const dxPx = ev.clientX - startX;
      const dxDays = Math.round(dxPx / ppd);
      if (dxDays !== 0) moved = true;
      const offset = dxDays * ppd;
      dragBars.forEach(b => {
        b.style.left = (origLefts.get(b) + offset) + 'px';
      });
      arrowState.forEach(a => {
        const sx = a.origSx + (dragSet.has(a.fromId) ? offset : 0);
        const tx = a.origTx + (dragSet.has(a.toId) ? offset : 0);
        const d = routeArrow(sx, a.sy, tx, a.ty);
        a.hitPath.setAttribute('d', d);
        if (a.visPath) a.visPath.setAttribute('d', d);
      });
    }
    function onUp(ev) {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      dragBars.forEach(b => b.classList.remove('dragging'));
      if (!moved) {
        openTaskPopover(taskId);
        return;
      }
      const dxDays = Math.round((ev.clientX - startX) / ppd);
      const send = reason => {
        const extra = reason ? { reason } : {};
        if (isMulti) {
          commit(`/tasks/move-many/`, {
            task_ids: dragIds.join(','), delta_days: dxDays, ...extra,
          });
        } else {
          commit(`/tasks/${taskId}/move/`, { start: fmt(addDays(startDate, dxDays)), ...extra });
        }
      };
      const newEnds = dragBars.map(b => fmt(addDays(parseDate(b.dataset.end), dxDays)));
      const restore = () => dragBars.forEach(b => { b.style.left = origLefts.get(b) + 'px'; });
      if (!promptForPushedMilestone(dragBars, newEnds, send, restore)) send('');
    }
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  // ---------------------------------------------------------------------- //
  // Edge resize                                                            //
  // ---------------------------------------------------------------------- //
  function resizeEnd(evt, taskId) {
    if (evt.button !== 0) return;
    evt.preventDefault();
    evt.stopPropagation();
    const handle = evt.currentTarget;
    const bar = handle.parentElement;
    const startX = evt.clientX;
    const ppd = pxPerDay();
    const origWidth = parseFloat(bar.style.width);
    const [ey, em, ed] = bar.dataset.end.split('-').map(Number);
    const origEnd = new Date(ey, em - 1, ed);
    bar.classList.add('dragging');
    function onMove(ev) {
      const dxPx = ev.clientX - startX;
      const dxDays = Math.round(dxPx / ppd);
      const newW = Math.max(2, origWidth + dxDays * ppd);
      bar.style.width = newW + 'px';
    }
    function onUp(ev) {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      bar.classList.remove('dragging');
      const dxDays = Math.round((ev.clientX - startX) / ppd);
      if (dxDays === 0) return;
      const newEnd = fmt(addDays(origEnd, dxDays));
      const send = reason => commit(`/tasks/${taskId}/resize/end/`, reason ? { end: newEnd, reason } : { end: newEnd });
      const restore = () => { bar.style.width = origWidth + 'px'; };
      if (!promptForPushedMilestone([bar], [newEnd], send, restore)) send('');
    }
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  function resizeStart(evt, taskId) {
    if (evt.button !== 0) return;
    evt.preventDefault();
    evt.stopPropagation();
    const handle = evt.currentTarget;
    const bar = handle.parentElement;
    const startX = evt.clientX;
    const ppd = pxPerDay();
    const origLeft = parseFloat(bar.style.left);
    const origWidth = parseFloat(bar.style.width);
    const [sy, sm, sd] = bar.dataset.start.split('-').map(Number);
    const origStart = new Date(sy, sm - 1, sd);
    bar.classList.add('dragging');
    function onMove(ev) {
      const dxPx = ev.clientX - startX;
      const dxDays = Math.round(dxPx / ppd);
      const newLeft = origLeft + dxDays * ppd;
      const newWidth = Math.max(2, origWidth - dxDays * ppd);
      bar.style.left = newLeft + 'px';
      bar.style.width = newWidth + 'px';
    }
    function onUp(ev) {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      bar.classList.remove('dragging');
      const dxDays = Math.round((ev.clientX - startX) / ppd);
      if (dxDays === 0) return;
      const newStart = fmt(addDays(origStart, dxDays));
      commit(`/tasks/${taskId}/resize/start/`, { start: newStart });
    }
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  // ---------------------------------------------------------------------- //
  // Dependency-handle drag                                                  //
  // ---------------------------------------------------------------------- //
  function depHandle(evt, fromTaskId) {
    if (evt.button !== 0) return;
    evt.preventDefault();
    evt.stopPropagation();

    // Draw a dashed line from the source bar's right edge to the cursor while
    // the user drags, so the gesture is discoverable. The line lives in an
    // overlay-local SVG that we tear down on mouseup.
    const fromBar = evt.currentTarget.parentElement;
    const overlay = document.getElementById('overlay');
    const overlayRect = overlay.getBoundingClientRect();
    const fromRect = fromBar.getBoundingClientRect();
    const sx = fromRect.right - overlayRect.left;
    const sy = fromRect.top + fromRect.height / 2 - overlayRect.top;
    // The overlay itself has width:0 (its absolute children don't contribute
    // to its intrinsic size). Use the existing #arrows SVG's rendered size
    // to know where the chart actually extends.
    const refSvg = document.getElementById('arrows');
    const refRect = refSvg ? refSvg.getBoundingClientRect() : overlayRect;
    const dragW = refRect.width;
    const dragH = overlayRect.height;

    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('id', 'dep-drag');
    // Sizing the SVG explicitly is what locks 1 user-unit = 1 pixel for the
    // path coordinates. Without these attrs, the user coord system defaults
    // to the spec's 300×150 and the path renders far outside the visible area.
    svg.setAttribute('width', String(dragW));
    svg.setAttribute('height', String(dragH));
    Object.assign(svg.style, {
      position: 'absolute', top: '0', left: '0',
      pointerEvents: 'none', overflow: 'visible', zIndex: '50',
    });
    const path = document.createElementNS(NS, 'path');
    // Match the committed-arrow style so the preview shows exactly what the
    // final dependency will look like.
    path.setAttribute('stroke', '#475569');
    path.setAttribute('stroke-width', '1.5');
    path.setAttribute('fill', 'none');
    path.setAttribute('marker-end', 'url(#arrowhead)');
    svg.appendChild(path);
    overlay.appendChild(svg);

    function onMove(ev) {
      const tx = ev.clientX - overlayRect.left;
      const ty = ev.clientY - overlayRect.top;
      path.setAttribute('d', routeArrow(sx, sy, tx, ty));
    }
    function onUp(ev) {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      svg.remove();
      let hit = document.elementsFromPoint(ev.clientX, ev.clientY)
        .find(el => el.classList && el.classList.contains('bar'));
      if (!hit) {
        hit = [...document.querySelectorAll('.bar')].find(el => {
          const r = el.getBoundingClientRect();
          return ev.clientX >= r.left && ev.clientX <= r.right &&
            ev.clientY >= r.top && ev.clientY <= r.bottom;
        });
      }
      if (!hit) {
        // gettext() comes from Django's JavaScriptCatalog (djangojs domain),
        // loaded via the jsi18n <script> in app-shell. Falls back to the
        // source string if the catalog hasn't loaded.
        const _ = window.gettext || (s => s);
        flashHint(_('Drop on another task to create a dependency.'));
        return;
      }
      const toId = hit.dataset.taskId;
      if (!toId || Number(toId) === fromTaskId) return;
      commit(`/dependencies/`, {
        predecessor: fromTaskId, successor: toId,
      });
    }
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  // Inject a transient toast into the slot the server normally writes to,
  // mirroring its DOM shape so it picks up the existing `.toast` styling.
  function flashHint(msg) {
    const slot = document.getElementById('toast-slot');
    if (!slot) return;
    slot.innerHTML = '';
    const t = document.createElement('div');
    t.className = 'toast';
    t.textContent = msg;
    slot.appendChild(t);
    setTimeout(() => { if (slot.contains(t)) t.remove(); }, 2500);
  }

  // ---------------------------------------------------------------------- //
  // Explicit task-row creation and milestone placement                    //
  // ---------------------------------------------------------------------- //
  const DEFAULT_TASK_DAYS = 7;
  let creationMode = null;
  let creationGestureCleanup = null;

  function creationMessage(type) {
    const _ = window.gettext || (s => s);
    return type === 'task'
      ? _('A new task row is highlighted. Click for a 7-day task, or drag to set its dates. Press Escape to cancel.')
      : _('Milestone placement: Move over the timeline to preview a date, then click to place it. Press Escape to cancel.');
  }

  function updateCreationHint() {
    document.getElementById('creation-hint')?.remove();
    if (!creationMode) return;
    const slot = document.getElementById('toast-slot');
    if (!slot) return;
    const hint = document.createElement('div');
    hint.id = 'creation-hint';
    hint.className = 'nano-toast';
    const text = document.createElement('span');
    text.textContent = creationMessage(creationMode.type);
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'toast-action';
    cancel.textContent = (window.gettext || (s => s))('Cancel');
    cancel.addEventListener('click', cancelCreationMode);
    hint.append(text, cancel);
    slot.appendChild(hint);
  }

  function applyCreationMode() {
    const sc = chartScroll();
    if (!sc) return;
    document.querySelectorAll(
      '.task-creation-left, .task-creation-timeline, .creation-milestone-preview',
    ).forEach(row => row.remove());
    sc.classList.toggle('creation-mode', Boolean(creationMode));
    sc.classList.toggle('creation-mode-task', creationMode?.type === 'task');
    sc.classList.toggle('creation-mode-milestone', creationMode?.type === 'milestone');
    document.querySelectorAll('.project-create-btn').forEach(button => {
      const active = creationMode
        && Number(button.dataset.projectId) === creationMode.projectId
        && button.dataset.creationType === creationMode.type;
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    document.querySelectorAll('.chart-row.proj').forEach(row => {
      row.classList.toggle(
        'creation-target',
        creationMode?.type === 'milestone'
          && Number(row.dataset.projectId) === creationMode.projectId,
      );
    });
    if (creationMode?.type === 'task') insertTaskCreationRow();
    if (creationMode?.type === 'milestone') insertMilestoneCreationGhost();
    updateCreationHint();
    requestAnimationFrame(recalcArrows);
  }

  function cancelCreationMode() {
    const cleanup = creationGestureCleanup;
    creationGestureCleanup = null;
    if (cleanup) cleanup();
    creationMode = null;
    applyCreationMode();
  }

  function finishCreationMode() {
    creationGestureCleanup = null;
    creationMode = null;
    applyCreationMode();
  }

  function setCreationMode(type, projectId) {
    if (type !== 'task' && type !== 'milestone') return;
    const next = { type, projectId: Number(projectId) };
    if (creationMode?.type === next.type && creationMode.projectId === next.projectId) {
      cancelCreationMode();
      return;
    }
    cancelCreationMode();
    creationMode = next;
    discardDrawer();
    applyCreationMode();
  }

  function dayAnchor(day, ppd) {
    return (day + 0.5) * ppd;
  }

  function clampDay(day, width, ppd) {
    return Math.max(0, Math.min(Math.round(width / ppd) - 1, day));
  }

  function dayAtX(x, width, ppd) {
    // The whole day cell selects its center anchor, including its right half.
    return clampDay(Math.floor(x / ppd), width, ppd);
  }

  function addDateTooltip(parent, text) {
    const tooltip = document.createElement('span');
    tooltip.className = 'creation-date-tooltip';
    tooltip.textContent = text;
    parent.appendChild(tooltip);
    return tooltip;
  }

  function daysBetween(start, end) {
    return Math.round((
      Date.UTC(end.getFullYear(), end.getMonth(), end.getDate())
      - Date.UTC(start.getFullYear(), start.getMonth(), start.getDate())
    ) / ONE_DAY);
  }

  function positionTaskRange(ghost, startDay, endDay, ppd, chartStart) {
    ghost.style.left = `${dayAnchor(startDay, ppd)}px`;
    ghost.style.width = `${(endDay - startDay) * ppd}px`;
    ghost.querySelector('.creation-date-tooltip').textContent =
      `${displayDate(fmt(addDays(chartStart, startDay)))} – ${displayDate(fmt(addDays(chartStart, endDay)))}`;
  }

  function positionTaskCreationGhost(row, day, ppd) {
    const ghost = row.querySelector('.task-creation-ghost');
    if (!ghost) return;
    positionTaskRange(ghost, day, day + DEFAULT_TASK_DAYS, ppd, chartStartDate());
    creationMode.previewStartDay = day;
  }

  function positionMilestoneCreationGhost(row, day, ppd) {
    const preview = row.querySelector('.creation-milestone-preview');
    if (!preview) return;
    preview.style.left = `${dayAnchor(day, ppd)}px`;
    preview.querySelector('.creation-date-tooltip').textContent =
      displayDate(fmt(addDays(chartStartDate(), day)));
    creationMode.previewDay = day;
  }

  function milestoneCreationHover(evt) {
    if (creationGestureCleanup || creationMode?.type !== 'milestone') return;
    const row = evt.currentTarget;
    if (Number(row.dataset.projectId) !== creationMode.projectId) return;
    const rect = row.getBoundingClientRect();
    const ppd = pxPerDay();
    positionMilestoneCreationGhost(row, dayAtX(evt.clientX - rect.left, rect.width, ppd), ppd);
  }

  function insertMilestoneCreationGhost() {
    const row = document.querySelector(
      `.chart-row.proj[data-project-id="${creationMode.projectId}"]`,
    );
    if (!row) return;
    const preview = document.createElement('div');
    preview.className = 'creation-milestone-preview';
    addDateTooltip(preview, '');
    row.appendChild(preview);
    const initialDay = creationMode.previewDay
      ?? daysBetween(chartStartDate(), new Date());
    const ppd = pxPerDay();
    positionMilestoneCreationGhost(row, clampDay(initialDay, row.offsetWidth, ppd), ppd);
    row.addEventListener('pointermove', milestoneCreationHover);
  }

  function taskCreationChartContext(projectId) {
    const sc = chartScroll();
    if (sc?.dataset.viewMode !== 'project'
      || !document.getElementById(`project-group-${projectId}`)) return null;
    return {
      start: sc.dataset.chartStart,
      end: sc.dataset.chartEnd,
      zoom: sc.dataset.zoom,
      ppd: Number(sc.dataset.pxPerDay),
    };
  }

  function commitTaskRange(projectId, startDay, endDay) {
    const cs = chartStartDate();
    finishCreationMode();
    commit('/tasks/create/', {
      chart_context: taskCreationChartContext(projectId),
      project_id: projectId,
      title: 'New task',
      start: fmt(addDays(cs, startDay)),
      end: fmt(addDays(cs, endDay)),
    });
  }

  function insertTaskCreationRow() {
    const projectId = creationMode.projectId;
    const group = document.querySelector(`.project-group[data-project-id="${projectId}"]`);
    const projectRow = group?.querySelector(':scope > .chart-row.proj');
    if (!group || !projectRow) return;
    const _ = window.gettext || (s => s);
    const color = projectRow.style.getPropertyValue('--project-color');

    const left = document.createElement('div');
    left.className = 'left-cell task-creation-left creation-target';
    left.dataset.projectId = String(projectId);
    left.style.setProperty('--project-color', color);
    const copy = document.createElement('span');
    copy.className = 'task-creation-copy';
    const title = document.createElement('strong');
    title.textContent = _('New task');
    const instruction = document.createElement('span');
    instruction.textContent = _('Click or drag the timeline to schedule it');
    copy.append(title, instruction);
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'task-creation-cancel';
    cancel.setAttribute('aria-label', _('Cancel new task'));
    cancel.textContent = '×';
    cancel.addEventListener('click', cancelCreationMode);
    left.append(copy, cancel);

    const row = document.createElement('div');
    row.className = 'chart-row task-creation-timeline creation-target';
    row.dataset.projectId = String(projectId);
    row.style.setProperty('--project-color', color);
    row.style.width = projectRow.style.width;
    row.tabIndex = 0;
    row.setAttribute('aria-label', _('Schedule new task'));
    const ghost = document.createElement('div');
    ghost.className = 'task-creation-ghost';
    const label = document.createElement('span');
    label.className = 'task-creation-ghost-label';
    label.textContent = _('New task');
    ghost.append(label);
    addDateTooltip(ghost, '');
    row.appendChild(ghost);
    projectRow.after(left, row);

    const initialDay = creationMode.previewStartDay
      ?? daysBetween(chartStartDate(), new Date());
    const ppd = pxPerDay();
    positionTaskCreationGhost(row, clampDay(initialDay, row.offsetWidth, ppd), ppd);
    row.addEventListener('pointermove', evt => {
      if (creationGestureCleanup || creationMode?.type !== 'task') return;
      const rect = row.getBoundingClientRect();
      positionTaskCreationGhost(row, dayAtX(evt.clientX - rect.left, rect.width, ppd), ppd);
    });
    row.addEventListener('pointerdown', evt => projectRowMouseDown(evt, projectId));
    row.addEventListener('keydown', evt => {
      if ((evt.key === 'Enter' || evt.key === ' ') && creationMode?.type === 'task') {
        evt.preventDefault();
        const startDay = creationMode.previewStartDay ?? initialDay;
        commitTaskRange(projectId, startDay, startDay + DEFAULT_TASK_DAYS);
      }
    });
  }

  function projectRowMouseDown(evt, projectId) {
    if (evt.button !== 0) return;
    if (evt.target.classList.contains('milestone')
     || evt.target.classList.contains('milestone-label')) return;

    const isTaskCreationRow = evt.currentTarget.classList.contains('task-creation-timeline');
    const isProjectRow = evt.currentTarget.classList.contains('proj');
    const explicitType = creationMode?.projectId === Number(projectId)
      && ((creationMode.type === 'task' && isTaskCreationRow)
        || (creationMode.type === 'milestone' && isProjectRow))
      ? creationMode.type : null;
    const isShortcut = !explicitType && isProjectRow && evt.shiftKey;
    if (!explicitType && !isShortcut) return;

    evt.preventDefault();
    const row = evt.currentTarget;
    const rect = row.getBoundingClientRect();
    const clampX = clientX => Math.max(0, Math.min(rect.width, clientX - rect.left));
    const startXLocal = clampX(evt.clientX);
    const ppd = pxPerDay();
    const cs = chartStartDate();
    const startDay = dayAtX(startXLocal, rect.width, ppd);
    let cleaned = false;

    if (explicitType === 'milestone') {
      const preview = row.querySelector('.creation-milestone-preview');

      function position(clientX) {
        const day = dayAtX(clientX - rect.left, rect.width, ppd);
        positionMilestoneCreationGhost(row, day, ppd);
        return addDays(cs, day);
      }
      position(evt.clientX);

      function cleanup() {
        if (cleaned) return;
        cleaned = true;
        if (creationGestureCleanup === cleanup) creationGestureCleanup = null;
        document.removeEventListener('pointermove', onMove);
        document.removeEventListener('pointerup', onUp);
        document.removeEventListener('pointercancel', onCancel);
        preview.remove();
      }
      function onMove(ev) { position(ev.clientX); }
      function onUp(ev) {
        const date = position(ev.clientX);
        cleanup();
        finishCreationMode();
        addMilestone(projectId, fmt(date));
      }
      function onCancel() {
        cleanup();
        cancelCreationMode();
      }
      creationGestureCleanup = cleanup;
      document.addEventListener('pointermove', onMove);
      document.addEventListener('pointerup', onUp);
      document.addEventListener('pointercancel', onCancel);
      return;
    }

    const isDraftRow = explicitType === 'task' && isTaskCreationRow;
    const rb = isDraftRow
      ? row.querySelector('.task-creation-ghost')
      : document.createElement('div');
    rb.id = 'rubber-band';
    rb.classList.add('placing');
    if (!isDraftRow) {
      rb.style.top = '4px';
      rb.style.height = `${row.offsetHeight - 8}px`;
      addDateTooltip(rb, '');
      row.appendChild(rb);
    }
    let moved = false;

    function rangeAt(clientX) {
      const x = clampX(clientX);
      if (Math.abs(x - startXLocal) > 4) moved = true;
      const currentDay = dayAtX(x, rect.width, ppd);
      const loDay = Math.min(startDay, currentDay);
      const hiDay = Math.max(startDay, currentDay);
      const endDay = moved ? Math.max(loDay + 1, hiDay) : loDay + DEFAULT_TASK_DAYS;
      positionTaskRange(rb, loDay, endDay, ppd, cs);
      return { loDay, hiDay: endDay };
    }
    rangeAt(evt.clientX);

    function cleanup() {
      if (cleaned) return;
      cleaned = true;
      if (creationGestureCleanup === cleanup) creationGestureCleanup = null;
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onCancel);
      if (isDraftRow) {
        rb.removeAttribute('id');
        rb.classList.remove('placing');
      } else {
        rb.remove();
      }
    }
    function onMove(ev) { rangeAt(ev.clientX); }
    function onUp(ev) {
      const range = rangeAt(ev.clientX);
      cleanup();
      if (isShortcut && !moved) {
        addMilestone(projectId, fmt(addDays(cs, dayAtX(clampX(ev.clientX), rect.width, ppd))));
        return;
      }
      if (explicitType) {
        commitTaskRange(projectId, range.loDay, range.hiDay);
      } else {
        commit('/tasks/create/', {
          project_id: projectId,
          chart_context: taskCreationChartContext(projectId),
          title: 'New task',
          start: fmt(addDays(cs, range.loDay)),
          end: fmt(addDays(cs, range.hiDay)),
        });
      }
    }
    function onCancel() {
      cleanup();
      if (explicitType) cancelCreationMode();
    }
    creationGestureCleanup = cleanup;
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel);
  }

  // ---------------------------------------------------------------------- //
  // Milestone — drag to reschedule, click to edit (task-linked or free)    //
  // ---------------------------------------------------------------------- //
  let pendingMilestoneMove = null;

  function milestoneMoveDialog() {
    return document.getElementById('milestone-move-dialog');
  }

  function syncMilestoneMoveReason(textarea) {
    const submit = document.getElementById('milestone-move-submit');
    if (submit) submit.disabled = textarea.required && textarea.value.trim().length < 3;
  }

  function chooseMilestoneMoveReason(reason) {
    const textarea = document.getElementById('milestone-move-reason');
    if (!textarea) return;
    textarea.value = reason;
    syncMilestoneMoveReason(textarea);
    textarea.focus();
  }

  async function showMilestoneMovePrompt({ milestoneId, title, originalDate, newDate, requireReason, data, restore, onConfirm }) {
    const dialog = milestoneMoveDialog();
    if (!dialog) return;
    const [oy, om, od] = originalDate.split('-').map(Number);
    const [ny, nm, nd] = newDate.split('-').map(Number);
    const days = Math.round((new Date(ny, nm - 1, nd) - new Date(oy, om - 1, od)) / ONE_DAY);
    const absDays = Math.abs(days);
    const _ = window.gettext || (s => s);
    const unit = absDays === 1 ? _('day') : _('days');
    const direction = days > 0 ? _('later') : _('earlier');

    pendingMilestoneMove = { milestoneId, data, restore, requireReason, onConfirm };
    dialog.querySelector('[data-milestone-title]').textContent = title;
    dialog.querySelector('[data-original-date]').textContent = displayDate(originalDate);
    dialog.querySelector('[data-new-date]').textContent = displayDate(newDate);
    dialog.querySelector('[data-date-delta]').textContent = `(${absDays} ${unit} ${direction})`;
    const textarea = dialog.querySelector('textarea[name="reason"]');
    textarea.value = '';
    textarea.required = requireReason;
    dialog.querySelector('[data-optional-reason]').hidden = requireReason;
    // Fetch at opening time: a worker may have frozen the batch since the last
    // chart patch. Never prefill a stale reason from an already queued card.
    const pending = pendingMilestoneMove;
    let reason = '';
    try {
      const response = await fetch(`/milestones/${milestoneId}/pending-reason/`, { cache: 'no-store' });
      if (response.ok) reason = (await response.json()).reason || '';
    } catch (_) { /* Optional prefill must not prevent moving a milestone. */ }
    if (pendingMilestoneMove !== pending) return;
    textarea.value = reason;
    syncMilestoneMoveReason(textarea);
    dialog.showModal();
    requestAnimationFrame(() => textarea.focus());
  }

  function cancelMilestoneMove() {
    const pending = pendingMilestoneMove;
    pendingMilestoneMove = null;
    if (pending?.restore) pending.restore();
    const dialog = milestoneMoveDialog();
    if (dialog?.open) dialog.close();
  }

  function confirmMilestoneMove() {
    const textarea = document.getElementById('milestone-move-reason');
    const reason = textarea?.value.trim() || '';
    if (!pendingMilestoneMove || (pendingMilestoneMove.requireReason && reason.length < 3)) return;
    const pending = pendingMilestoneMove;
    pendingMilestoneMove = null;
    const dialog = milestoneMoveDialog();
    if (dialog?.open) dialog.close();
    if (pending.onConfirm) {
      pending.onConfirm(reason);
      return;
    }
    const { _update: isUpdate, ...data } = pending.data;
    commit(`/milestones/${pending.milestoneId}/${isUpdate ? 'update' : 'move'}/`, {
      ...data,
      reason,
    });
  }

  function submitMilestoneForm(form) {
    const values = Object.fromEntries(new FormData(form).entries());
    delete values.csrfmiddlewaretoken;
    const originalDate = form.dataset.originalDate;
    const newDate = values.date;
    const requireReasonCheckbox = form.elements.require_move_reason;
    const requireReason = form.dataset.requiresMoveReason === 'true'
      || Boolean(requireReasonCheckbox?.checked);
    if (requireReasonCheckbox) {
      values.require_move_reason = requireReasonCheckbox.checked;
    }
    const promptReason = requireReason || milestoneMoveDialog()?.dataset.promptOptionalReason === 'true';
    if (promptReason && newDate && originalDate && newDate !== originalDate) {
      showMilestoneMovePrompt({
        milestoneId: form.dataset.milestoneId,
        title: values.title || '',
        originalDate,
        newDate,
        requireReason,
        data: { ...values, _update: true },
        restore: () => { form.elements.date.value = originalDate; },
      });
      return;
    }
    commit(`/milestones/${form.dataset.milestoneId}/update/`, values);
  }

  function milestoneMouseDown(evt, milestoneId) {
    if (evt.button !== 0) return;
    evt.preventDefault();
    evt.stopPropagation();

    const target = evt.currentTarget;
    const startX = evt.clientX;
    const startY = evt.clientY;
    const ppd = pxPerDay();
    const origDate = target.dataset.date;
    const [oy, om, od] = origDate.split('-').map(Number);
    const origDateObj = new Date(oy, om - 1, od);
    const origDiamondLeft = parseFloat(target.style.left);
    const label = target.nextElementSibling;
    const origLabelLeft = (label && label.classList.contains('milestone-label'))
      ? parseFloat(label.style.left) : null;
    // A milestone never moves before its latest task end: the drag stops there.
    const minDays = target.dataset.minDate
      ? Math.round((parseDate(target.dataset.minDate) - origDateObj) / ONE_DAY)
      : -Infinity;
    const clampDays = dx => Math.max(dx, minDays);
    let moved = false;

    function onMove(ev) {
      const dxPx = ev.clientX - startX;
      const dxDays = clampDays(Math.round(dxPx / ppd));
      if (Math.abs(ev.clientX - startX) > 3 || Math.abs(ev.clientY - startY) > 3) {
        moved = true;
      }
      target.style.left = (origDiamondLeft + dxDays * ppd) + 'px';
      if (origLabelLeft !== null) {
        label.style.left = (origLabelLeft + dxDays * ppd) + 'px';
      }
    }
    function onUp(ev) {
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      if (!moved) {
        openMilestonePopover(milestoneId);
        return;
      }
      const dxDays = clampDays(Math.round((ev.clientX - startX) / ppd));
      if (dxDays === 0) return;
      const newDate = fmt(addDays(origDateObj, dxDays));
      const requireReason = target.dataset.requiresMoveReason === 'true';
      if (!requireReason && milestoneMoveDialog()?.dataset.promptOptionalReason !== 'true') {
        commit(`/milestones/${milestoneId}/move/`, { date: newDate });
        return;
      }
      showMilestoneMovePrompt({
        milestoneId,
        title: target.dataset.title || '',
        originalDate: origDate,
        newDate,
        requireReason,
        data: { date: newDate },
        restore: () => {
          target.style.left = origDiamondLeft + 'px';
          if (origLabelLeft !== null) label.style.left = origLabelLeft + 'px';
        },
      });
    }
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  }

  function addMilestone(projectId, date) {
    commit(`/projects/${projectId}/milestones/`, date ? { date } : {});
  }

  // ---------------------------------------------------------------------- //
  // Drawer (task / milestone / project editors and the People sheet)       //
  // ---------------------------------------------------------------------- //
  // Server returns a fragment whose root is <div id="drawer-slot">…</div>;
  // Datastar swaps it into the persistent drawer shell. The slot's "is
  // populated?" state drives the slide-in via a :has() rule in CSS.
  function openTaskPopover(taskId) {
    fetchInto(`/tasks/${taskId}/popover/`);
  }
  function focusTask(taskId) {
    const sc = chartScroll();
    const bar = document.getElementById(`bar-${taskId}`);
    if (sc && bar) {
      const leftW = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--left-w')) || 240;
      const timelineWidth = sc.clientWidth - leftW;
      sc.scrollLeft = bar.offsetLeft + bar.offsetWidth / 2 - timelineWidth / 2;
    }
    openTaskPopover(taskId);
  }
  function openProjectPopover(projectId) {
    fetchInto(`/projects/${projectId}/popover/`);
  }

  // Project ordering is deliberately gated behind a dedicated mode so normal
  // clicks keep opening the editor and cannot accidentally move a project.
  // SortableJS owns only whole project groups; every drop is forwarded through
  // nano-commit so Datastar posts it and applies the server-rendered chart.
  let projectSortMode = false;
  let projectSortable = null;
  function projectSortModeActive() {
    return projectSortMode;
  }
  function syncProjectSortable() {
    const grid = document.getElementById('grid');
    if (projectSortable && projectSortable.el !== grid) {
      projectSortable.destroy();
      projectSortable = null;
    }
    if (!projectSortMode || !grid || !window.Sortable) {
      if (projectSortable) {
        projectSortable.destroy();
        projectSortable = null;
      }
      return;
    }
    if (projectSortable) return;

    const sc = chartScroll();
    let lockedScrollLeft = null;
    function lockHorizontalScroll() {
      if (lockedScrollLeft !== null && sc.scrollLeft !== lockedScrollLeft) {
        sc.scrollLeft = lockedScrollLeft;
      }
    }
    function unlockHorizontalScroll() {
      lockHorizontalScroll();
      sc.removeEventListener('scroll', lockHorizontalScroll);
      lockedScrollLeft = null;
    }

    projectSortable = window.Sortable.create(grid, {
      animation: 150,
      draggable: '.project-group',
      handle: '.project-drag-handle',
      dataIdAttr: 'data-project-id',
      ghostClass: 'sortable-ghost',
      chosenClass: 'sortable-chosen',
      dragClass: 'sortable-drag',
      scroll: sc,
      bubbleScroll: false,
      scrollFn(_offsetX, offsetY, _originalEvent, _touchEvent, scrollEl) {
        // Keep useful vertical edge scrolling, but never let a project sort
        // shift the timeline away from the date range the user was viewing.
        lockHorizontalScroll();
        scrollEl.scrollTop += offsetY;
      },
      onStart() {
        lockedScrollLeft = sc.scrollLeft;
        sc.addEventListener('scroll', lockHorizontalScroll);
      },
      onMove(evt) {
        lockHorizontalScroll();
        // Completed projects are displayed as a separate group below active
        // projects, so they can only be reordered within that group.
        return evt.dragged.classList.contains('completed') === evt.related.classList.contains('completed');
      },
      onEnd() {
        const ids = Array.from(grid.querySelectorAll(':scope > .project-group'))
          .map(group => group.dataset.projectId);
        unlockHorizontalScroll();
        commit('/projects/reorder/', { project_ids: ids.join(',') });
      },
    });
  }
  function applyProjectSortMode() {
    const sc = chartScroll();
    if (sc) sc.classList.toggle('project-sort-mode', projectSortMode);
    const button = document.getElementById('project-sort-toggle');
    if (button) button.setAttribute('aria-pressed', projectSortMode ? 'true' : 'false');
    syncProjectSortable();
  }
  function toggleProjectSortMode() {
    projectSortMode = !projectSortMode;
    if (projectSortMode) cancelCreationMode();
    applyProjectSortMode();
    closeDrawer();
    return projectSortMode;
  }
  function openMilestonePopover(milestoneId) {
    fetchInto(`/milestones/${milestoneId}/popover/`);
  }

  function initialDrawerForm() {
    return document.querySelector('#drawer-slot form[data-initial="true"][data-discard-url]');
  }

  function closeDrawer() {
    const slot = document.getElementById('drawer-slot');
    if (slot) slot.innerHTML = '';
  }

  function discardDrawer() {
    const form = initialDrawerForm();
    if (!form) {
      closeDrawer();
      return;
    }
    const url = form.dataset.discardUrl;
    form.dataset.initial = 'discarding';
    commit(url, {});
  }

  function onCollapseChanged(id, urlBase) {
    requestAnimationFrame(recalcArrows);
    const token = csrfToken();
    if (token) {
      const base = urlBase || '/projects';
      fetch(`${base}/${id}/toggle-collapse/`, {
        method: 'POST',
        headers: { 'X-CSRFToken': token },
      });
    }
  }

  function onCollapseAllChanged(collapse, ids, urlBase) {
    requestAnimationFrame(recalcArrows);
    const token = csrfToken();
    if (token) {
      const base = urlBase || '/projects';
      fetch(`${base}/set-collapsed/`, {
        method: 'POST',
        headers: { 'X-CSRFToken': token, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'ids=' + (collapse ? ids.join(',') : ''),
      });
    }
  }

  function recalcArrows() {
    const grid = document.getElementById('grid');
    if (!grid) return;
    const barYCenters = {};
    const barPos = {};
    let y = 0;
    for (const el of grid.querySelectorAll('.chart-row')) {
      if (el.matches('.chart-row.proj')) {
        y += 36;
      } else if (el.matches('.chart-row.add-project-spacer')) {
        // PMs see "Add Project" spacer rows before and after the project list
        // (chart.html). They take a full row_h of vertical space — counting
        // them keeps arrow y-coords aligned with bar y-coords.
        y += 32;
      } else if (el.matches('.chart-row.gitlab-issue')) {
        if (getComputedStyle(el).display !== 'none') y += 32;
      } else if (el.matches('.chart-row.task-creation-timeline')) {
        y += 32;
      } else if (el.matches('.chart-row[data-task-id]')) {
        if (getComputedStyle(el).display === 'none') continue;
        const taskId = el.dataset.taskId;
        const bar = el.querySelector('.bar');
        if (bar) {
          barYCenters[taskId] = y + 16;
          barPos[taskId] = { x: parseFloat(bar.style.left), w: parseFloat(bar.style.width) };
        }
        y += 32;
      }
    }
    for (const hit of document.querySelectorAll('#arrows path.hit[data-dep]')) {
      const [fromId, toId] = hit.dataset.dep.split('-');
      const vis = hit.nextElementSibling;
      if (!barYCenters[fromId] || !barYCenters[toId]) {
        hit.style.display = 'none';
        if (vis) vis.style.display = 'none';
        continue;
      }
      hit.style.display = '';
      if (vis) vis.style.display = '';
      const d = routeArrow(
        barPos[fromId].x + barPos[fromId].w, barYCenters[fromId],
        barPos[toId].x, barYCenters[toId],
      );
      hit.setAttribute('d', d);
      if (vis) vis.setAttribute('d', d);
    }
  }

  // ---------------------------------------------------------------------- //
  // Sidebar width resize                                                   //
  // ---------------------------------------------------------------------- //
  // The sidebar is the sticky-left column controlled by the --left-w CSS
  // variable on :root. Setting it on document.documentElement.style survives
  // SSE chart patches (which only replace #grid-scroll's contents). The final
  // width is persisted to the Django session via Datastar so the server can
  // render --left-w on the next full page load.
  const SIDEBAR_MIN = 140;
  const SIDEBAR_MAX = 600;

  function setSidebarWidth(px) {
    const clamped = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, px));
    document.documentElement.style.setProperty('--left-w', clamped + 'px');
    return clamped;
  }

  // Pointer events so the gesture works for both mouse and touch (finger drag
  // on tablets/phones). Touch drags don't fire mousedown/mousemove/mouseup —
  // only pointer/touch events. CSS `touch-action: none` on the handle keeps
  // the browser from hijacking the drag for page scroll.
  function sidebarResizeStart(evt) {
    if (evt.button !== 0) return;
    evt.preventDefault();
    const handle = evt.currentTarget;
    const startX = evt.clientX;
    const origW = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--left-w')) || 240;
    handle.classList.add('dragging');
    document.body.style.cursor = 'ew-resize';
    function onMove(ev) {
      setSidebarWidth(origW + (ev.clientX - startX));
    }
    function onUp(ev) {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      document.removeEventListener('pointercancel', onUp);
      handle.classList.remove('dragging');
      document.body.style.cursor = '';
      const finalW = setSidebarWidth(origW + (ev.clientX - startX));
      commit('/ui/sidebar-width/', { width: finalW });
    }
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onUp);
  }

  // ---------------------------------------------------------------------- //
  // Person assignment pill editors                                        //
  // ---------------------------------------------------------------------- //
  const personEditorConfig = {
    project: {
      editorId: 'project-responsible-editor',
      pillClass: 'project-responsible-pill',
      emptyId: 'project-responsible-empty',
      assignMeId: 'project-assign-me',
      pickerId: 'project-responsible-people',
      inputName: 'responsible_person_ids',
    },
    task: {
      editorId: 'task-assignee-editor',
      pillClass: 'task-assignee-pill',
      emptyId: 'task-assignee-empty',
      assignMeId: 'task-assign-me',
      pickerId: 'task-assignees',
      inputName: 'assignee_ids',
    },
  };

  function syncPersonEditor(kind) {
    const config = personEditorConfig[kind];
    const editor = document.getElementById(config.editorId);
    if (!editor) return;
    const selectedIds = new Set(
      [...editor.querySelectorAll(`.${config.pillClass}:not([hidden])`)]
        .map(pill => pill.dataset.personId)
    );
    const empty = document.getElementById(config.emptyId);
    if (empty) empty.hidden = selectedIds.size > 0;
    const assignMe = document.getElementById(config.assignMeId);
    if (assignMe) assignMe.hidden = selectedIds.size > 0;
    const picker = document.getElementById(config.pickerId);
    if (picker) {
      for (const option of picker.options) {
        if (option.value) option.disabled = selectedIds.has(option.value);
      }
      picker.value = '';
    }
  }

  function setPersonSelection(kind, personId, selected, allowRemove = false) {
    const config = personEditorConfig[kind];
    const editor = document.getElementById(config.editorId);
    if (!editor) return;
    const pill = editor.querySelector(`.${config.pillClass}[data-person-id="${personId}"]`);
    if (!pill) return;
    pill.hidden = !selected;
    const input = pill.querySelector(`input[name="${config.inputName}"]`);
    if (input) input.disabled = !selected;
    const remove = pill.querySelector('button');
    if (remove && selected && (editor.dataset.canEdit === 'true' || allowRemove)) {
      remove.hidden = false;
    }
    syncPersonEditor(kind);
  }

  function addPersonFromPicker(kind, picker) {
    const personId = picker && picker.value;
    if (personId) setPersonSelection(kind, personId, true);
  }

  function addProjectResponsible(picker) { addPersonFromPicker('project', picker); }
  function removeProjectResponsible(personId) { setPersonSelection('project', String(personId), false); }
  function assignProjectToMe(personId) { setPersonSelection('project', String(personId), true, true); }
  function addTaskAssignee(picker) { addPersonFromPicker('task', picker); }
  function removeTaskAssignee(personId) { setPersonSelection('task', String(personId), false); }
  function assignTaskToMe(personId) { setPersonSelection('task', String(personId), true, true); }

  // ---------------------------------------------------------------------- //
  // Misc                                                                   //
  // ---------------------------------------------------------------------- //
  // Position the workspace popover below the chevron trigger. Called from
  // `data-on:toggle` when the native popover opens; native popover renders in
  // the top layer (escaping sidebar overflow clipping) so we just need to set
  // its viewport coordinates.
  function positionWorkspaceMenu(menu) {
    const trigger = document.querySelector('.ws-chevron-btn');
    if (!trigger || !menu) return;
    const r = trigger.getBoundingClientRect();
    menu.style.top = `${r.bottom + 4}px`;
    menu.style.left = `12px`;
  }

  // Native popovers escape chart/table overflow clipping. Keep them in the viewport.
  function positionGitLabPopover(menu) {
    const trigger = document.getElementById(menu.dataset.triggerId);
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const margin = 8;
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    const viewportWidth = document.documentElement.clientWidth;
    const below = rect.bottom + 4;
    const top = below + height <= window.innerHeight - margin ? below : rect.top - height - 4;
    menu.style.left = `${Math.max(margin, Math.min(rect.right - width, viewportWidth - width - margin))}px`;
    menu.style.top = `${Math.max(margin, Math.min(top, window.innerHeight - height - margin))}px`;
    menu.querySelector('[role=menuitem]')?.focus({ preventScroll: true });
  }

  function scrollToToday() {
    const sc = chartScroll();
    const line = document.getElementById('today-line');
    if (!sc || !line) return;
    const dx = parseFloat(line.style.left) || line.offsetLeft;
    const leftW = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--left-w')) || 240;
    sc.scrollLeft = Math.max(0, dx - (sc.clientWidth - leftW) / 2);
  }

  // ---------------------------------------------------------------------- //
  window.nano = {
    barMouseDown, resizeStart, resizeEnd, depHandle,
    projectRowMouseDown, milestoneMouseDown,
    syncMilestoneMoveReason, chooseMilestoneMoveReason,
    cancelMilestoneMove, confirmMilestoneMove, taskFormReady,
    submitMilestoneForm, sidebarResizeStart,
    openTaskPopover, openProjectPopover, openMilestonePopover, focusTask, addMilestone,
    setCreationMode, cancelCreationMode,
    toggleProjectSortMode, projectSortModeActive,
    closeDrawer, discardDrawer, onCollapseChanged, onCollapseAllChanged, recalcArrows,
    scrollToToday, positionWorkspaceMenu, positionGitLabPopover,
    addProjectResponsible, removeProjectResponsible, assignProjectToMe,
    addTaskAssignee, removeTaskAssignee, assignTaskToMe,
  };

  // Re-apply .bar.selected whenever the chart fragment is patched in (SSE
  // round-trips replace bar elements wholesale, so the class is gone otherwise).
  // We watch `body` rather than `#grid-scroll` because Datastar's patch
  // replaces the #grid-scroll element itself — an observer bound to the old
  // element would be orphaned. childList only (no attributes) keeps this
  // quiet during drags, which mutate style but never insert nodes.
  // Delegate so the shortcut also works in drawers/replies inserted by SSE.
  // requestSubmit preserves validation, submitter name/value, and Datastar's
  // normal submit handler; form.submit() would bypass all three.
  const textInputTypes = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number']);
  document.addEventListener('keydown', evt => {
    if (evt.defaultPrevented || evt.isComposing || evt.key !== 'Enter'
      || !(evt.ctrlKey || evt.metaKey) || evt.altKey) return;
    const field = evt.target;
    if (!(field instanceof HTMLTextAreaElement)
      && !(field instanceof HTMLInputElement && textInputTypes.has(field.type))) return;
    const form = field.form;
    if (!form) return;
    evt.preventDefault();
    if (evt.repeat || field.readOnly || field.matches(':disabled')
      || form.getAttribute('aria-busy') === 'true') return;
    // Do not skip a disabled primary button and accidentally invoke a later
    // destructive action (e.g. Save / Disable public roadmap).
    const submitter = Array.from(form.elements).find(control => control.type === 'submit'
      && control.getClientRects().length && getComputedStyle(control).visibility === 'visible');
    if (!submitter || submitter.matches(':disabled, [aria-disabled="true"]')) return;
    form.requestSubmit(submitter);
  });

  document.addEventListener('keydown', evt => {
    if (evt.key === 'Escape') {
      clearSelection();
      cancelCreationMode();
    }
  });

  // Datastar fires `datastar-fetch` with detail.type = "finished" after the
  // SSE response has been processed and all chart DOM patches applied.
  // That's our cue to re-attach .selected to currently-selected bars (the
  // server template doesn't know about selection state, so the patched
  // markup arrives without the class).
  document.addEventListener('datastar-fetch', evt => {
    if (evt.detail && evt.detail.type === 'finished') {
      applySelection();
      applyProjectSortMode();
      applyCreationMode();
      recalcArrows();
    }
  });

  document.addEventListener('DOMContentLoaded', () => {
    applyProjectSortMode();
    setTimeout(scrollToToday, 0);
  });
})();
