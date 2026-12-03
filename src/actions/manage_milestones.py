"""Write operations for milestones."""

from datetime import date

from django.core.exceptions import ValidationError
from django.db import transaction
from django.utils.translation import gettext as _

from actions.activity import change_set, created_changes, deleted_changes, log_activity, snapshot
from actions.teams_notifications import (
    MILESTONE_CREATED,
    MILESTONE_DELETED,
    milestone_event_names_from_changes,
    milestone_snapshot,
    queue_milestone_notification,
    queue_project_notification,
)
from data.models import Milestone, Project
from actions.sync_milestones import MilestoneBeforeItsTasks, last_task


MILESTONE_FIELDS = ["title", "description", "date", "require_move_reason"]
DEFAULT_MILESTONE_TITLE = "New milestone"


def _is_default_created_milestone(milestone: Milestone) -> bool:
    return milestone.title == DEFAULT_MILESTONE_TITLE and not milestone.description.strip()


class MilestoneHasTasks(ValidationError):
    """A milestone with tasks stays in their project."""

    def __init__(self, milestone):
        self.milestone = milestone
        super().__init__(_("“%(milestone)s” has tasks, so it stays in their project. Take the tasks off it first.")
                         % {"milestone": milestone.title})


def milestone_values(milestone: Milestone) -> dict:
    values = snapshot(milestone, MILESTONE_FIELDS)
    values["project"] = milestone.project.name
    tasks = list(milestone.tasks.order_by("end", "id").values_list("title", flat=True))
    if tasks:
        values["tasks"] = tasks
    return values


@transaction.atomic
def create_milestone(
    *, workspace, project_id: int, title: str, on: date, actor=None,
) -> Milestone | None:
    try:
        proj = Project.objects.get(id=project_id, workspace=workspace)
    except Project.DoesNotExist:
        return None
    milestone = Milestone.objects.create(
        project=proj, title=title.strip() or "Milestone", date=on,
        is_placeholder=title.strip() == DEFAULT_MILESTONE_TITLE,
    )
    changes = created_changes(milestone_values(milestone))
    log_activity(
        workspace=workspace,
        actor=actor,
        action="milestone.created",
        entity=milestone,
        changes=changes,
    )
    if not milestone.is_placeholder:
        queue_milestone_notification(
            project=proj,
            milestone=milestone,
            event_names={MILESTONE_CREATED},
            actor=actor,
        )
    return milestone


@transaction.atomic
def update_milestone(
    *,
    workspace,
    milestone_id: int,
    title: str | None = None,
    description: str | None = None,
    on: date | None = None,
    project_id: int | None = None,
    require_move_reason: bool | None = None,
    move_reason: str | None = None,
    actor=None,
) -> Milestone | None:
    """Edit a milestone. Moving it never changes its tasks: it cannot go before
    their latest end (MilestoneBeforeItsTasks), and a milestone with tasks
    stays in their project (MilestoneHasTasks)."""
    try:
        m = Milestone.objects.select_related("project").get(
            id=milestone_id, project__workspace=workspace
        )
    except Milestone.DoesNotExist:
        return None
    before_project = m.project
    notification_before = milestone_snapshot(m)
    before = milestone_values(m)
    if on is not None and on != m.date:
        last = last_task(m)
        if last is not None and on < last.end:
            raise MilestoneBeforeItsTasks(m, last)
        m.date = on
    if project_id is not None and project_id != m.project_id:
        if m.tasks.exists():
            raise MilestoneHasTasks(m)
        new_project = Project.objects.filter(id=project_id, workspace=workspace).first()
        if new_project is not None:
            m.project = new_project
    if require_move_reason is not None:
        m.require_move_reason = require_move_reason
    if title is not None:
        m.title = title.strip() or m.title
    if description is not None:
        m.description = description
    m.save()
    m = Milestone.objects.select_related("project").get(id=m.id)
    after = milestone_values(m)
    changes = change_set(before, after)
    if before_project.id != m.project_id:
        changes["project"] = {"from": before_project.name, "to": m.project.name}
    moved = "date" in changes
    reason = (move_reason or "").strip()
    log_activity(
        workspace=workspace,
        actor=actor,
        action="milestone.moved" if moved else "milestone.updated",
        entity=m,
        changes=changes,
        metadata={"reason": reason[:500]} if moved and reason else None,
        skip_empty_changes=True,
    )
    event_names = milestone_event_names_from_changes(changes)
    if m.is_placeholder:
        if _is_default_created_milestone(m):
            event_names = set()
        else:
            m.is_placeholder = False
            m.save(update_fields=["is_placeholder"])
            event_names = {MILESTONE_CREATED}
    if event_names:
        queue_milestone_notification(
            project=m.project,
            milestone=m,
            event_names=event_names,
            actor=actor,
            move_reason=reason if moved else "",
            related_project_ids=(before_project.id,),
            before=None if MILESTONE_CREATED in event_names else notification_before,
        )
    return m


@transaction.atomic
def delete_milestone(*, workspace, milestone_id: int, actor=None) -> bool:
    milestone = Milestone.objects.filter(
        id=milestone_id, project__workspace=workspace
    ).select_related("project").first()
    if milestone is None:
        return False
    values = milestone_values(milestone)
    changes = deleted_changes(values)
    label = milestone.title
    entity_id = milestone.id
    if not milestone.is_placeholder:
        queue_project_notification(
            project=milestone.project,
            event_names={MILESTONE_DELETED},
            before=milestone_snapshot(milestone), after=None,
            actor=actor,
            milestone_id=entity_id,
        )
    milestone.delete()
    log_activity(
        workspace=workspace,
        actor=actor,
        action="milestone.deleted",
        entity_type="milestone",
        entity_id=entity_id,
        entity_label=label,
        changes=changes,
    )
    return True
