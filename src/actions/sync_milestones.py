"""Milestones never lie before their tasks: push them out, with history and
notifications, and refuse changes that would need an absent move reason."""

from django.core.exceptions import ValidationError
from django.db.models import F, Max
from django.utils.formats import date_format
from django.utils.translation import gettext as _

from actions.activity import log_activity
from actions.teams_notifications import MILESTONE_MOVED, milestone_snapshot, queue_milestone_notification
from data.models import Milestone

MIN_MOVE_REASON_LENGTH = 3


class MoveReasonRequired(ValidationError):
    """A task change would push a milestone that only moves with a reason."""

    def __init__(self, milestone):
        self.milestone = milestone
        super().__init__(
            _("This change moves “%(milestone)s”, which needs a reason. Give one of at least three characters.")
            % {"milestone": milestone.title}
        )


class MilestoneBeforeItsTasks(ValidationError):
    """A milestone cannot move before the latest end of its tasks."""

    def __init__(self, milestone, task):
        self.milestone = milestone
        self.task = task
        super().__init__(
            _("“%(milestone)s” can’t move before “%(task)s” ends on %(date)s.")
            % {"milestone": milestone.title, "task": task.title, "date": date_format(task.end, "d.m.Y")}
        )


def last_task(milestone):
    """The milestone's task that ends last (None without tasks)."""
    return milestone.tasks.order_by("-end", "-id").first()


def require_push_reason(new_ends, reason) -> None:
    """Refuse a direct task change that pushes a reason-guarded milestone
    without a reason. ``new_ends`` maps each changed task to its new end;
    pushes caused only by the dependency cascade need none."""
    if len((reason or "").strip()) >= MIN_MOVE_REASON_LENGTH:
        return
    for task, new_end in new_ends:
        milestone = task.milestone
        if milestone is not None and milestone.require_move_reason and new_end > milestone.date:
            raise MoveReasonRequired(milestone)


def push_milestones(workspace, *, actor=None, direct_task_ids=(), move_reason=""):
    """Push every milestone that now lies before one of its tasks out to the
    latest task end. Pulling tasks earlier never moves a milestone back.
    Milestones pushed by a task the actor changed carry the actor's reason."""
    late = (
        Milestone.objects.filter(project__workspace=workspace)
        .annotate(latest_end=Max("tasks__end"))
        .filter(latest_end__gt=F("date"))
        .select_related("project__workspace")
    )
    direct = set(direct_task_ids)
    for milestone in late:
        before = milestone_snapshot(milestone)
        previous = milestone.date
        milestone.date = milestone.latest_end
        milestone.save(update_fields=["date", "updated_at"])
        reason = ""
        if direct and milestone.tasks.filter(id__in=direct).exists():
            reason = (move_reason or "").strip()[:500]
        log_activity(
            workspace=workspace, actor=actor, action="milestone.moved", entity=milestone,
            changes={"date": {"from": previous.isoformat(), "to": milestone.date.isoformat()}},
            metadata={"reason": reason} if reason else None,
        )
        if not milestone.is_placeholder:
            queue_milestone_notification(
                project=milestone.project, milestone=milestone, event_names={MILESTONE_MOVED},
                actor=actor, move_reason=reason, before=before,
            )
