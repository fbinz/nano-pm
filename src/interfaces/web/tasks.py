"""Task endpoints — CRUD, move, resize, popover."""

from django.contrib import messages
from django.contrib.auth.decorators import login_required
from django.core.exceptions import ValidationError
from django.db.models import Q
from django.http import Http404, HttpRequest, HttpResponse
from django.shortcuts import redirect, render
from django.utils import timezone
from django.utils.translation import gettext as _
from django.views.decorators.http import require_http_methods

from datastar_py.django import (
    ServerSentEventGenerator as SSE,
    datastar_response,
)
from django_cotton import render_component

from actions.manage_tasks import (
    create_task, update_task, delete_task, move_task, move_many_tasks,
    resize_start, resize_end,
)
from data.models import Dependency, Milestone, Person, Project
from data.models.task import status_for_dates
from readers import get_task

from .detail_forms import TaskDetailForm
from permissions import led_projects
from .helpers import (
    refused,
    can_manage_task, is_pm, parse_iso, patch_chart, patch_created_task, request_data, request_person,
    workspace_context,
)
from .guards import (
    task_editor_required, task_gesture_allowed, task_update_allowed, tasks_gesture_allowed,
)


@require_http_methods(["GET", "POST"])
@login_required
def task_detail(request: HttpRequest, task_id: int) -> HttpResponse:
    task = get_task(request.workspace, task_id)
    if task is None:
        raise Http404
    can_edit = can_manage_task(request, task)
    if request.method == "POST" and not can_edit:
        return HttpResponse(status=403)
    form = TaskDetailForm(
        request.POST if request.method == "POST" else None,
        task=task, workspace=request.workspace,
        led_projects=led_projects(request, request.workspace),
    ) if can_edit else None
    if request.method == "POST" and form.is_valid():
        data = form.cleaned_data
        try:
            update_task(
                workspace=request.workspace, task_id=task.id,
                title=data["title"], description=data["description"],
                start=data["start"], end=data["end"], project_id=data["project_id"].id,
                assignee_ids=[person.id for person in data["assignee_ids"]],
                milestone_id=data["milestone_id"].id if data["milestone_id"] else 0,
                reason=data["reason"],
                actor=request.user,
            )
        except ValidationError as error:
            form.add_error("reason", error)
        else:
            messages.success(request, _("Task saved."))
            return redirect("task_detail", task_id=task.id)
    dependencies = Dependency.objects.filter(
        predecessor__project__workspace=request.workspace,
        successor__project__workspace=request.workspace,
    ).select_related("predecessor__project", "successor__project")
    return render(request, "components/screens/tasks/detail.html", {
        "task": task,
        "form": form, "can_edit": can_edit,
        "edit_label": _("Edit task"), "save_label": _("Save task"),
        "status": status_for_dates(task.start, task.end, timezone.localdate()),
        "duration_days": (task.end - task.start).days,
        "milestone": task.milestone,
        "preds": list(dependencies.filter(successor=task).order_by("predecessor__start", "id")),
        "succs": list(dependencies.filter(predecessor=task).order_by("successor__start", "id")),
        "is_pm": is_pm(request),
        **workspace_context(request),
    }, status=400 if request.method == "POST" else 200)


def render_task_popover(request: HttpRequest, task_id: int, *, is_initial: bool = False) -> str | None:
    """Render the task-popover fragment for `task_id`, or None if it's gone."""
    task = get_task(request.workspace, task_id)
    if task is None:
        return None
    # Moving a task into another project needs lead rights there.
    projects = list(
        Project.objects.filter(workspace=request.workspace)
        .filter(Q(pk=task.project_id) | Q(pk__in=led_projects(request, request.workspace)))
        .only("id", "name")
    )
    people = list(Person.objects.filter(workspace=request.workspace).prefetch_related("teams"))
    preds = list(
        Dependency.objects.filter(successor=task)
        .select_related("predecessor")
    )
    succs = list(
        Dependency.objects.filter(predecessor=task)
        .select_related("successor")
    )
    task.assignee_ids = list(task.assignees.values_list("id", flat=True))
    task.project_id = task.project.id
    # Every milestone of the task's project, with or without tasks.
    milestone_options = list(
        Milestone.objects.filter(project=task.project).exclude(pk=task.milestone_id).order_by("date", "id")
    )
    can_edit = can_manage_task(request, task)
    current_person = request_person(request)
    return render_component(
        request, "screens/gantt/task-popover",
        task=task, projects=projects, people=people,
        milestone_options=milestone_options,
        preds=preds, succs=succs, can_edit=can_edit,
        current_person=current_person,
        can_assign_self=(current_person is not None and not task.assignee_ids),
        is_initial=is_initial,
    )


@login_required
@datastar_response
def task_popover(request: HttpRequest, task_id: int):
    fragment = render_task_popover(request, task_id)
    if fragment is None:
        return
    yield SSE.patch_elements(fragment)


@require_http_methods(["POST"])
@login_required
@task_update_allowed
@datastar_response
def task_update(request: HttpRequest, task_id: int):
    title = request.POST.get("title", "").strip() or None
    description = request.POST.get("description") if "description" in request.POST else None
    start = parse_iso(request.POST.get("start", ""))
    end = parse_iso(request.POST.get("end", ""))
    project_id_raw = request.POST.get("project_id")
    project_id = int(project_id_raw) if project_id_raw and project_id_raw.isdigit() else None
    assignee_ids = [int(x) for x in request.POST.getlist("assignee_ids") if x.isdigit()]
    milestone_id = None
    if "milestone_id" in request.POST:
        raw_milestone_id = request.POST.get("milestone_id", "")
        milestone_id = int(raw_milestone_id) if raw_milestone_id.isdigit() else 0
    try:
        update_task(
            workspace=request.workspace,
            task_id=task_id,
            title=title,
            description=description,
            start=start,
            end=end,
            project_id=project_id,
            assignee_ids=assignee_ids,
            milestone_id=milestone_id,
            reason=request.POST.get("reason", ""),
            actor=request.user,
        )
    except ValidationError as error:
        yield from refused(request, error)
        return
    yield patch_chart(request)
    yield SSE.patch_elements('<div id="drawer-slot"></div>')


@require_http_methods(["POST"])
@login_required
@task_gesture_allowed
@datastar_response
def task_move(request: HttpRequest, task_id: int):
    data = request_data(request)
    new_start = parse_iso(data.get("start", ""))
    if new_start is None:
        return
    try:
        move_task(workspace=request.workspace, task_id=task_id, new_start=new_start,
                  reason=str(data.get("reason", "")), actor=request.user)
    except ValidationError as error:
        yield from refused(request, error)
        return
    yield patch_chart(request)


@require_http_methods(["POST"])
@login_required
@tasks_gesture_allowed
@datastar_response
def task_move_many(request: HttpRequest):
    """Bulk-shift a set of tasks by a common day delta."""
    data = request_data(request)
    raw_ids = data.get("task_ids", "")
    task_ids = [int(x) for x in raw_ids.split(",") if x.strip().lstrip("-").isdigit()]
    try:
        delta_days = int(data.get("delta_days", "0"))
    except ValueError:
        delta_days = 0
    if not task_ids or delta_days == 0:
        return
    try:
        move_many_tasks(workspace=request.workspace, task_ids=task_ids, delta_days=delta_days,
                        reason=str(data.get("reason", "")), actor=request.user)
    except ValidationError as error:
        yield from refused(request, error)
        return
    yield patch_chart(request)


@require_http_methods(["POST"])
@login_required
@task_gesture_allowed
@datastar_response
def task_resize_start(request: HttpRequest, task_id: int):
    data = request_data(request)
    new_start = parse_iso(data.get("start", ""))
    if new_start is None:
        return
    resize_start(workspace=request.workspace, task_id=task_id, new_start=new_start, actor=request.user)
    yield patch_chart(request)


@require_http_methods(["POST"])
@login_required
@task_gesture_allowed
@datastar_response
def task_resize_end(request: HttpRequest, task_id: int):
    data = request_data(request)
    new_end = parse_iso(data.get("end", ""))
    if new_end is None:
        return
    try:
        resize_end(workspace=request.workspace, task_id=task_id, new_end=new_end,
                   reason=str(data.get("reason", "")), actor=request.user)
    except ValidationError as error:
        yield from refused(request, error)
        return
    yield patch_chart(request)


@require_http_methods(["POST"])
@login_required
@datastar_response
def task_create(request: HttpRequest):
    data = request_data(request)
    project_id = int(data.get("project_id", 0) or 0)
    start = parse_iso(data.get("start", ""))
    end = parse_iso(data.get("end", ""))
    title = data.get("title", "").strip() or "New task"
    if not project_id or start is None or end is None:
        return
    task, _ = create_task(
        workspace=request.workspace, project_id=project_id, title=title, start=start, end=end,
        actor=request.user,
    )
    if task is None:
        return
    yield patch_created_task(request, task.project_id, data.get("chart_context"))
    fragment = render_task_popover(request, task.id, is_initial=True)
    if fragment is not None:
        yield SSE.patch_elements(fragment)


@require_http_methods(["POST"])
@login_required
@task_editor_required
@datastar_response
def task_delete_view(request: HttpRequest, task_id: int):
    delete_task(workspace=request.workspace, task_id=task_id, actor=request.user)
    yield patch_chart(request)
    yield SSE.patch_elements('<div id="drawer-slot"></div>')
