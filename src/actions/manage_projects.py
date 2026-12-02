"""Write operations for projects."""

from django.core.exceptions import ValidationError
from django.db import transaction
from django.db.models import Q
from django.utils import timezone

from actions.activity import change_set, created_changes, deleted_changes, log_activity, snapshot
from actions.manage_milestones import delete_milestone
from actions.gitlab_matching import sync_completion, retire_project
from data.models import (
    Dependency, Membership, Person, Project, ProjectPhase, ProjectJournalEntry,
    JournalKind, WorkspaceRole, WorkloadProjectAllocation,
)
from data.models.project import PROJECT_COLORS


PROJECT_FIELDS = [
    "name", "description", "color", "order", "completed_at", "public_roadmap_visible",
    "phase", "outcome", "scope", "constraints", "checkpoint", "checkpoint_date",
]


def _project_values(project: Project, fields: list[str] | None = None) -> dict:
    values = snapshot(project, fields or PROJECT_FIELDS)
    values["responsible_people"] = list(
        project.responsible_people.order_by("name", "id").values_list("name", flat=True)
    )
    return values


def create_project(
    *,
    workspace,
    name: str = "New project",
    color: str | None = None,
    position: str = "end",
    actor=None,
) -> Project:
    orders = list(
        Project.objects.filter(workspace=workspace)
        .order_by("order").values_list("order", flat=True)
    )
    if not orders:
        next_order = 1.0
    elif position == "start":
        next_order = orders[0] - 1.0
    else:
        next_order = orders[-1] + 1.0
    if color is None:
        color = PROJECT_COLORS[len(orders) % len(PROJECT_COLORS)]
    project = Project.objects.create(
        workspace=workspace, name=name, color=color, order=next_order,
        created_by=actor if getattr(actor, "is_authenticated", False) else None,
    )
    log_activity(
        workspace=workspace,
        actor=actor,
        action="project.created",
        entity=project,
        changes=created_changes(_project_values(project)),
    )
    return project


def update_project(
    *,
    workspace,
    project_id: int,
    name: str | None = None,
    description: str | None = None,
    color: str | None = None,
    responsible_person_ids: list[int] | None = None,
    public_roadmap_visible: bool | None = None,
    outcome: str | None = None,
    scope: str | None = None,
    constraints: str | None = None,
    checkpoint: str | None = None,
    checkpoint_date=...,
    actor=None,
) -> Project | None:
    try:
        proj = Project.objects.prefetch_related("responsible_people").get(
            id=project_id, workspace=workspace
        )
    except Project.DoesNotExist:
        return None
    update_fields = [
        "name", "description", "color", "public_roadmap_visible",
        "outcome", "scope", "constraints", "checkpoint", "checkpoint_date",
    ]
    before = _project_values(proj, update_fields)
    if name is not None:
        proj.name = name
    if description is not None:
        proj.description = description
    if color is not None:
        proj.color = color
    if public_roadmap_visible is not None:
        proj.public_roadmap_visible = public_roadmap_visible
    brief_values = {
        "outcome": outcome, "scope": scope,
        "constraints": constraints, "checkpoint": checkpoint,
    }
    for field, value in brief_values.items():
        if value is not None:
            setattr(proj, field, value)
    if checkpoint_date is not ...:
        proj.checkpoint_date = checkpoint_date
    proj.save()
    if responsible_person_ids is not None:
        valid_ids = Person.objects.filter(
            id__in=responsible_person_ids,
            workspace=workspace,
        ).values_list("id", flat=True)
        proj.responsible_people.set(valid_ids)
    log_activity(
        workspace=workspace,
        actor=actor,
        action="project.updated",
        entity=proj,
        changes=change_set(before, _project_values(proj, update_fields)),
        skip_empty_changes=True,
    )
    return proj


def move_project(*, workspace, project_id: int, direction: int, actor=None) -> Project | None:
    """Swap order with the immediate neighbour (direction = -1 up, +1 down)."""
    try:
        proj = Project.objects.get(id=project_id, workspace=workspace)
    except Project.DoesNotExist:
        return None
    qs = Project.objects.filter(workspace=workspace).order_by("order", "id")
    ordered = list(qs)
    idx = next((i for i, p in enumerate(ordered) if p.id == proj.id), -1)
    nidx = idx + direction
    if idx < 0 or nidx < 0 or nidx >= len(ordered):
        return proj
    a, b = ordered[idx], ordered[nidx]
    before = {a.id: snapshot(a, ["order"]), b.id: snapshot(b, ["order"])}
    a.order, b.order = b.order, a.order
    Project.objects.bulk_update([a, b], fields=["order"])
    log_activity(
        workspace=workspace,
        actor=actor,
        action="project.moved",
        entity=proj,
        changes={str(p.id): change_set(before[p.id], snapshot(p, ["order"])) for p in (a, b)},
        metadata={"direction": direction, "swapped_with": b.id if a.id == proj.id else a.id},
    )
    return proj


@transaction.atomic
def reorder_projects(*, workspace, project_ids: list[int], actor=None) -> list[Project]:
    """Reorder the supplied projects within their existing workspace order slots.

    Keeping unmentioned projects in place makes reordering safe when the chart is
    filtered or completed projects are hidden.
    """
    projects = list(
        Project.objects.select_for_update()
        .filter(workspace=workspace)
        .order_by("order", "id")
    )
    by_id = {project.id: project for project in projects}
    requested = []
    seen = set()
    for project_id in project_ids:
        if project_id in by_id and project_id not in seen:
            requested.append(project_id)
            seen.add(project_id)
    if len(requested) < 2:
        return projects

    slots = [project.order for project in projects if project.id in seen]
    before = {project_id: snapshot(by_id[project_id], ["order"]) for project_id in requested}
    changed = []
    for project_id, order in zip(requested, slots):
        project = by_id[project_id]
        if project.order != order:
            project.order = order
            changed.append(project)
    if not changed:
        return projects

    Project.objects.bulk_update(changed, fields=["order"])
    log_activity(
        workspace=workspace,
        actor=actor,
        action="project.moved",
        entity=by_id[requested[0]],
        changes={
            str(project.id): change_set(before[project.id], snapshot(project, ["order"]))
            for project in changed
        },
        metadata={"project_ids": requested},
    )
    return sorted(projects, key=lambda project: (project.order, project.id))


@transaction.atomic
def set_project_phase(*, workspace, project_id: int, phase: str, reason: str = "", actor=None) -> Project | None:
    """Phase and completion are one atomic transition, including GitLab checks."""
    if phase not in ProjectPhase.values:
        raise ValidationError("Invalid project phase.")
    try:
        proj = Project.objects.select_for_update().get(id=project_id, workspace=workspace)
    except Project.DoesNotExist:
        return None
    if proj.phase == phase:
        return proj
    previous = proj.phase
    before = snapshot(proj, ["phase", "completed_at"])
    completed = phase == ProjectPhase.COMPLETED
    if completed != proj.is_completed:
        sync_completion(proj, completed)
        proj.completed_at = timezone.now() if completed else None
    proj.phase = phase
    proj.save(update_fields=["phase", "completed_at", "updated_at"])
    ProjectJournalEntry.objects.create(
        project=proj, author=actor, author_label=actor.get_username() if actor else "",
        kind=JournalKind.PHASE, phase=phase, previous_phase=previous, body=reason.strip(),
    )
    action = "project.updated"
    if completed:
        action = "project.completed"
    elif previous == ProjectPhase.COMPLETED:
        action = "project.reopened"
    log_activity(
        workspace=workspace, actor=actor, action=action,
        entity=proj, changes=change_set(before, snapshot(proj, ["phase", "completed_at"])),
    )
    return proj


def set_project_completed(*, workspace, project_id: int, completed: bool, actor=None) -> Project | None:
    proj = Project.objects.filter(id=project_id, workspace=workspace).first()
    if proj is None or proj.is_completed == completed:
        return proj
    return set_project_phase(
        workspace=workspace, project_id=project_id,
        phase=ProjectPhase.COMPLETED if completed else ProjectPhase.DELIVERY, actor=actor,
    )


def move_project_to_workspace(
    *,
    user,
    workspace,
    project_id: int,
    target_workspace_id: int,
    actor=None,
) -> Project | None:
    """Move a project and its children to another workspace.

    Only PMs in both source and target workspaces may move projects. Tasks and
    milestones follow the project. Dependencies wholly inside the moved project
    are preserved; dependencies crossing the project boundary are removed so no
    cross-workspace dependency remains. Task assignees are remapped by linked
    user where possible and otherwise cleared.
    """
    source_pm = Membership.objects.filter(
        user=user, workspace=workspace, role=WorkspaceRole.PM
    ).exists()
    target_membership = Membership.objects.filter(
        user=user, workspace_id=target_workspace_id, role=WorkspaceRole.PM
    ).select_related("workspace").first()
    if not source_pm or target_membership is None or target_membership.workspace_id == workspace.id:
        return None

    with transaction.atomic():
        try:
            proj = Project.objects.select_for_update().get(id=project_id, workspace=workspace)
        except Project.DoesNotExist:
            return None

        source_workspace = workspace
        source_workspace_id = workspace.id
        source_workspace_name = workspace.name
        target_workspace = target_membership.workspace
        label = proj.name
        task_ids = set(proj.tasks.values_list("id", flat=True))
        assignees_by_task = {
            task.id: list(task.assignees.filter(user__isnull=False).values_list("user_id", flat=True))
            for task in proj.tasks.prefetch_related("assignees")
        }
        responsible_user_ids = list(
            proj.responsible_people.filter(user__isnull=False).values_list("user_id", flat=True)
        )
        linked_user_ids = {
            uid for uids in assignees_by_task.values() for uid in uids
        } | set(responsible_user_ids)
        target_people_by_user = {
            p.user_id: p
            for p in Person.objects.filter(
                workspace_id=target_workspace_id,
                user_id__in=linked_user_ids,
            )
        }

        if task_ids:
            Dependency.objects.filter(
                Q(predecessor_id__in=task_ids) | Q(successor_id__in=task_ids)
            ).exclude(
                predecessor_id__in=task_ids,
                successor_id__in=task_ids,
            ).delete()

        last_order = (
            Project.objects.filter(workspace_id=target_workspace_id)
            .order_by("-order")
            .values_list("order", flat=True)
            .first()
        )
        # External source data and credentials belong to the source workspace.
        retire_project(proj)
        # Subscriptions are workspace membership scoped; never move them across tenants.
        proj.subscriptions.all().delete()
        proj.public_subscriptions.all().delete()
        # Estimates belong to the original workspace, not to the moving project.
        WorkloadProjectAllocation.objects.filter(project=proj).update(project=None)
        proj.workspace = target_workspace
        proj.order = (last_order or 0) + 1.0
        proj.save(update_fields=["workspace", "order", "updated_at"])

        for task in proj.tasks.all():
            remapped = [
                target_people_by_user[uid]
                for uid in assignees_by_task.get(task.id, [])
                if uid in target_people_by_user
            ]
            task.assignees.set(remapped)
        proj.responsible_people.set(
            target_people_by_user[uid]
            for uid in responsible_user_ids
            if uid in target_people_by_user
        )

        changes = {
            "workspace": {"from": source_workspace_name, "to": target_workspace.name},
            "order": {"to": proj.order},
        }
        metadata = {"project_id": proj.id, "target_workspace_id": target_workspace_id}
        log_activity(
            workspace=source_workspace,
            actor=actor or user,
            action="project.moved",
            entity_type="project",
            entity_id=proj.id,
            entity_label=label,
            changes=changes,
            metadata=metadata,
        )
        log_activity(
            workspace=target_workspace,
            actor=actor or user,
            action="project.created",
            entity=proj,
            changes={"workspace": {"from": source_workspace_name, "to": target_workspace.name}},
            metadata={"source_workspace_id": source_workspace_id},
        )

        return proj


@transaction.atomic
def delete_project(*, workspace, project_id: int, actor=None) -> bool:
    project = Project.objects.filter(id=project_id, workspace=workspace).first()
    if project is None:
        return False
    values = _project_values(project)
    label = project.name
    entity_id = project.id
    for milestone_id in list(project.milestones.values_list("id", flat=True)):
        delete_milestone(workspace=workspace, milestone_id=milestone_id, actor=actor)
    retire_project(project)
    project.delete()
    log_activity(
        workspace=workspace,
        actor=actor,
        action="project.deleted",
        entity_type="project",
        entity_id=entity_id,
        entity_label=label,
        changes=deleted_changes(values),
    )
    return True
