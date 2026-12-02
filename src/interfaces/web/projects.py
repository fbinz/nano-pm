"""Project endpoints — CRUD, popover, collapse."""

from django.contrib import messages
from django.contrib.auth.decorators import login_required
from django.http import Http404, HttpRequest, HttpResponse
from django.core.exceptions import ValidationError
from django.db import IntegrityError
from django.shortcuts import redirect
from django.urls import reverse
from django.utils.translation import gettext as _
from django.views.decorators.http import require_http_methods

from datastar_py.django import (
    DatastarResponse,
    ServerSentEventGenerator as SSE,
    datastar_response,
)
from django_cotton import render_component

from actions.manage_projects import (
    create_project, update_project, delete_project, move_project, reorder_projects,
    move_project_to_workspace, set_project_completed,
)
from data.models import Membership, Person, WorkspaceRole
from data.models.project import PROJECT_COLORS
from readers import get_project

from .detail_forms import ProjectDetailForm
from .project_workspace import render_workspace, project_library
from actions.gitlab_matching import reopen_conflict
from .helpers import (
    collapsed_projects, set_collapsed_projects,
    show_completed, set_show_completed, patch_chart,
    team_filter, can_manage_project, request_data,
    request_person,
)
from .guards import project_delete_allowed
from permissions import can_delete_project


@require_http_methods(["GET", "POST"])
@login_required
def project_detail(request: HttpRequest, project_id: int):
    project = get_project(request.workspace, project_id)
    if project is None:
        raise Http404
    can_edit = can_manage_project(request, project)
    if request.method == "POST" and not can_edit:
        return HttpResponse(status=403)
    form = ProjectDetailForm(
        request.POST if request.method == "POST" else None,
        project=project, workspace=request.workspace,
    ) if can_edit else None
    if request.method == "POST" and form.is_valid():
        data = form.cleaned_data
        update_project(
            workspace=request.workspace, project_id=project.id,
            name=data["name"], description=data["description"], color=data["color"],
            responsible_person_ids=[person.id for person in data["responsible_person_ids"]],
            public_roadmap_visible=data["public_roadmap_visible"],
            actor=request.user,
        )
        messages.success(request, _("Project saved."))
        return redirect(reverse("project_detail", args=[project.id]) + "?tab=project")
    return render_workspace(request, project, form=form, status=400 if request.method == "POST" else 200)


@require_http_methods(["GET", "POST"])
@login_required
def project_create(request: HttpRequest):
    if request.method == "GET":
        return project_library(request)
    position = request.GET.get("position", "end")
    if position not in ("start", "end"):
        position = "end"
    create_project(workspace=request.workspace, position=position, actor=request.user)
    events = [patch_chart(request)]
    if team_filter(request):
        events.append(SSE.patch_elements(render_component(
            request, "screens/gantt/project-hidden-toast",
        )))
    return DatastarResponse(events)


@login_required
@datastar_response
def project_popover(request: HttpRequest, project_id: int):
    proj = get_project(request.workspace, project_id)
    if proj is None:
        return
    destination_workspaces = [
        m.workspace for m in Membership.objects.filter(
            user=request.user,
            role=WorkspaceRole.PM,
        ).exclude(
            workspace=request.workspace,
        ).select_related("workspace").order_by("workspace__name")
    ]
    proj.responsible_person_ids = list(
        proj.responsible_people.values_list("id", flat=True)
    )
    current_person = request_person(request)
    can_manage = can_manage_project(request, proj)
    yield SSE.patch_elements(
        render_component(
            request, "screens/gantt/project-popover",
            project=proj,
            gitlab_reopen_conflict=reopen_conflict(proj),
            people=Person.objects.filter(workspace=request.workspace)
                .prefetch_related("teams").order_by("name", "id"),
            colors=PROJECT_COLORS,
            destination_workspaces=destination_workspaces,
            can_manage=can_manage,
            can_delete=can_delete_project(request, proj),
            current_person=current_person,
            can_assign_self=(
                current_person is not None
                and not proj.responsible_person_ids
                and not can_manage
            ),
        )
    )


@require_http_methods(["POST"])
@login_required
@datastar_response
def project_update(request: HttpRequest, project_id: int):
    proj = get_project(request.workspace, project_id)
    if proj is None:
        return
    can_manage = can_manage_project(request, proj)
    responsible_person_ids = [
        int(value)
        for value in request.POST.getlist("responsible_person_ids")
        if value.isdigit()
    ]
    current_person = request_person(request)
    can_update_responsible_people = can_manage or (
        current_person is not None
        and not proj.responsible_people.exists()
        and set(responsible_person_ids) == {current_person.id}
    )
    update_project(
        workspace=request.workspace,
        project_id=project_id,
        name=request.POST.get("name") or None,
        description=request.POST.get("description") if "description" in request.POST else None,
        color=request.POST.get("color") or None,
        public_roadmap_visible=(
            request.POST.get("public_roadmap_visible") == "true"
            if can_manage and "public_roadmap_visible" in request.POST else None
        ),
        responsible_person_ids=(
            responsible_person_ids if can_update_responsible_people else None
        ),
        actor=request.user,
    )
    yield patch_chart(request)
    yield SSE.patch_elements('<div id="drawer-slot"></div>')


@require_http_methods(["POST"])
@login_required
@datastar_response
def project_move(request: HttpRequest, project_id: int):
    direction = int(request.GET.get("dir", "0") or 0)
    move_project(workspace=request.workspace, project_id=project_id, direction=direction, actor=request.user)
    yield patch_chart(request)
    yield SSE.patch_elements('<div id="drawer-slot"></div>')


@require_http_methods(["POST"])
@login_required
@datastar_response
def project_reorder(request: HttpRequest):
    raw_ids = str(request_data(request).get("project_ids", ""))
    project_ids = [int(value) for value in raw_ids.split(",") if value.strip().isdigit()]
    reorder_projects(workspace=request.workspace, project_ids=project_ids, actor=request.user)
    set_collapsed_projects(
        request,
        set(request.workspace.projects.values_list("id", flat=True)),
    )
    request.session.save()
    yield patch_chart(request)


@require_http_methods(["POST"])
@login_required
@datastar_response
def project_move_workspace(request: HttpRequest, project_id: int):
    try:
        target_workspace_id = int(request.POST.get("workspace_id", "0") or 0)
    except ValueError:
        target_workspace_id = 0
    moved = move_project_to_workspace(
        user=request.user,
        workspace=request.workspace,
        project_id=project_id,
        target_workspace_id=target_workspace_id,
        actor=request.user,
    )
    if moved is None:
        return
    yield patch_chart(request)
    yield SSE.patch_elements('<div id="drawer-slot"></div>')


@require_http_methods(["POST"])
@login_required
def project_toggle_completed(request: HttpRequest, project_id: int):
    proj = get_project(request.workspace, project_id)
    if proj is None:
        return HttpResponse(status=404)
    if not can_manage_project(request, proj):
        return HttpResponse(status=403)
    try:
        set_project_completed(
            workspace=request.workspace, project_id=project_id,
            completed=not proj.is_completed,
            actor=request.user,
        )
    except (ValidationError, IntegrityError):
        return HttpResponse(_("Another active project already collects this GitLab prefix. Disable collection or change its prefix before reopening."), status=409)
    return DatastarResponse([patch_chart(request), SSE.patch_elements('<div id="drawer-slot"></div>')])


@require_http_methods(["POST"])
@login_required
@datastar_response
def toggle_show_completed(request: HttpRequest):
    set_show_completed(request, not show_completed(request))
    request.session.save()
    yield patch_chart(request)
    yield SSE.patch_elements(render_component(
        request, "screens/gantt/show-completed-toggle",
        show_completed=show_completed(request),
    ))


@require_http_methods(["POST"])
@login_required
@project_delete_allowed
@datastar_response
def project_delete(request: HttpRequest, project_id: int):
    delete_project(workspace=request.workspace, project_id=project_id, actor=request.user)
    yield patch_chart(request)
    yield SSE.patch_elements('<div id="drawer-slot"></div>')


@require_http_methods(["POST"])
@login_required
def project_toggle_collapse(request: HttpRequest, project_id: int):
    """Persist the collapsed/expanded state to the session (fire-and-forget)."""
    if get_project(request.workspace, project_id) is None:
        return HttpResponse(status=404)
    collapsed = collapsed_projects(request)
    collapsed.symmetric_difference_update({project_id})
    set_collapsed_projects(request, collapsed)
    request.session.save()
    return HttpResponse(status=204)


@require_http_methods(["POST"])
@login_required
def set_all_collapsed(request: HttpRequest):
    """Persist the full collapsed set (fire-and-forget from collapse-all / expand-all)."""
    raw = request.POST.get("ids", "")
    ids = {int(x) for x in raw.split(",") if x.strip().isdigit()}
    set_collapsed_projects(request, ids)
    request.session.save()
    return HttpResponse(status=204)
