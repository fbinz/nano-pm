"""Server-side planning permissions for the chart's write endpoints.

Each guard checks the acting user before the view runs (specs/planning.allium,
"Permissions"). Form and button endpoints answer a denied request with 403.
Drag gestures instead re-render the unchanged chart, so a bar or milestone
dragged without permission snaps back rather than staying in its preview spot.
"""

from functools import wraps
from inspect import iscoroutinefunction

from asgiref.sync import sync_to_async

from django.http import HttpRequest, HttpResponse
from datastar_py.django import DatastarResponse

from data.models import Milestone, Project, Task
from permissions import can_delete_project, can_manage_project, can_manage_task

from .helpers import patch_chart, request_data


def _task(request: HttpRequest, task_id) -> Task | None:
    return (
        Task.objects.filter(id=task_id, project__workspace=request.workspace)
        .select_related("project")
        .first()
    )


def _milestone(request: HttpRequest, milestone_id) -> Milestone | None:
    return (
        Milestone.objects.filter(id=milestone_id, project__workspace=request.workspace)
        .select_related("project", "task__project")
        .first()
    )


def _project(request: HttpRequest, project_id) -> Project | None:
    return Project.objects.filter(id=project_id, workspace=request.workspace).first()


def _int(value) -> int | None:
    value = str(value if value is not None else "").strip()
    return int(value) if value.isdigit() else None


def _forbidden(request: HttpRequest):
    return HttpResponse(status=403)


def _restore_chart(request: HttpRequest):
    return DatastarResponse(patch_chart(request))


def _guard(allowed, deny):
    def decorator(view_func):
        # Datastar views are async; checks touch the database, so run them in
        # a thread there.
        if iscoroutinefunction(view_func):
            @wraps(view_func)
            async def async_wrapper(request: HttpRequest, *args, **kwargs):
                if not await sync_to_async(allowed, thread_sensitive=True)(request, *args, **kwargs):
                    return await sync_to_async(deny, thread_sensitive=True)(request)
                return await view_func(request, *args, **kwargs)

            return async_wrapper

        @wraps(view_func)
        def wrapper(request: HttpRequest, *args, **kwargs):
            if not allowed(request, *args, **kwargs):
                return deny(request)
            return view_func(request, *args, **kwargs)

        return wrapper

    return decorator


def _may_edit_task(request, task_id, **_):
    task = _task(request, task_id)
    return task is None or can_manage_task(request, task)


def _may_update_task(request, task_id, **_):
    task = _task(request, task_id)
    if task is None:
        return True
    if not can_manage_task(request, task):
        return False
    # Moving a task into another project also needs lead rights there.
    target_id = _int(request_data(request).get("project_id"))
    if target_id is not None and target_id != task.project_id:
        target = _project(request, target_id)
        return target is not None and can_manage_project(request, target)
    return True


def _may_move_tasks(request, **_):
    raw = str(request_data(request).get("task_ids", ""))
    ids = [int(x) for x in raw.split(",") if x.strip().isdigit()]
    tasks = Task.objects.filter(id__in=ids, project__workspace=request.workspace).select_related("project")
    return all(can_manage_task(request, task) for task in tasks)


def _may_move_milestone(request, milestone_id, **_):
    # Any member manages milestones, but moving a task-linked milestone
    # resizes its task, which needs editor rights on that task.
    milestone = _milestone(request, milestone_id)
    if milestone is None or milestone.task_id is None:
        return True
    return can_manage_task(request, milestone.task)


def _may_update_milestone(request, milestone_id, **_):
    milestone = _milestone(request, milestone_id)
    if milestone is None or milestone.task_id is None:
        return True
    new_date = str(request_data(request).get("date", "") or "")
    if new_date and new_date != milestone.date.isoformat():
        return can_manage_task(request, milestone.task)
    return True


def _may_delete_project(request, project_id, **_):
    project = _project(request, project_id)
    return project is None or can_delete_project(request, project)


def _may_link_tasks(request, predecessor_id=None, successor_id=None, **_):
    if predecessor_id is None:
        data = request_data(request)
        predecessor_id, successor_id = _int(data.get("predecessor")), _int(data.get("successor"))
    tasks = [_task(request, predecessor_id), _task(request, successor_id)]
    return all(task is None or can_manage_task(request, task) for task in tasks)


task_editor_required = _guard(_may_edit_task, _forbidden)
task_update_allowed = _guard(_may_update_task, _forbidden)
task_gesture_allowed = _guard(_may_edit_task, _restore_chart)
tasks_gesture_allowed = _guard(_may_move_tasks, _restore_chart)
milestone_update_allowed = _guard(_may_update_milestone, _forbidden)
milestone_gesture_allowed = _guard(_may_move_milestone, _restore_chart)
dependency_gesture_allowed = _guard(_may_link_tasks, _restore_chart)
project_delete_allowed = _guard(_may_delete_project, _forbidden)
