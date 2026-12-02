"""Validated, workspace-scoped workload configuration and immutable snapshots."""

from django.core.exceptions import PermissionDenied, ValidationError
from datetime import timedelta

from django.db import transaction
from django.utils import timezone
from django.utils.translation import gettext as _

from actions.activity import change_set, created_changes, log_activity, snapshot
from data.models import (
    Membership,
    Project,
    Workspace,
    WorkspaceRole,
    WorkloadAllocation,
    WorkloadCategory,
    WorkloadProjectAllocation,
    WorkloadReport,
)


CHECKIN_SNOOZE = timedelta(days=7)


def participates(membership):
    return membership is not None and membership.can_report_workload


def checkin_due(membership, now=None) -> bool:
    """Whether the recurring check-in currently asks this member for a report."""
    if not participates(membership) or not membership.workspace.workload_checkin_enabled:
        return False
    now = now or timezone.now()
    if membership.workload_snoozed_until and membership.workload_snoozed_until > now:
        return False
    latest = WorkloadReport.objects.filter(
        workspace=membership.workspace, user=membership.user_id
    ).first()
    if latest and latest.reviewed_at > now - timedelta(
        days=membership.workspace.workload_checkin_interval_days
    ):
        return False
    return WorkloadCategory.objects.filter(workspace=membership.workspace, active=True).exists()


def snooze_checkin(*, workspace, user):
    """"Remind me next week": only while a check-in is due."""
    membership = (
        Membership.objects.select_related("workspace")
        .filter(workspace=workspace, user=user)
        .first()
    )
    if not participates(membership):
        raise PermissionDenied
    if not checkin_due(membership):
        raise ValidationError(_("No check-in is due, so there is nothing to snooze."))
    membership.workload_snoozed_until = timezone.now() + CHECKIN_SNOOZE
    membership.save(update_fields=["workload_snoozed_until"])
    return membership


def can_review(workspace, previous) -> bool:
    """"Still accurate" needs exactly the active categories the report covers."""
    if previous is None:
        return False
    covered = {a.category_id for a in previous.allocations.all()}
    active = set(
        WorkloadCategory.objects.filter(workspace=workspace, active=True).values_list("id", flat=True)
    )
    return None not in covered and covered == active


def require_manager(workspace, user):
    if not Membership.objects.filter(
        workspace=workspace, user=user, role=WorkspaceRole.PM
    ).exists():
        raise PermissionDenied


@transaction.atomic
def set_participation(*, workspace, actor, membership_id, value):
    require_manager(workspace, actor)
    Workspace.objects.select_for_update().get(pk=workspace.pk)
    if value not in {"inherit", "included", "exempt"}:
        raise ValidationError(_("Invalid participation setting."))
    membership = (
        Membership.objects.select_related("user")
        .filter(workspace=workspace, id=membership_id)
        .first()
    )
    if membership is None:
        raise ValidationError(_("Member not found in this workspace."))
    before = snapshot(membership, ["workload_participation"])
    membership.workload_participation = value
    membership.save(update_fields=["workload_participation"])
    log_activity(
        workspace=workspace,
        actor=actor,
        action="workload_participation.updated",
        entity=membership,
        entity_label=membership.user.get_username(),
        changes=change_set(before, snapshot(membership, ["workload_participation"])),
        skip_empty_changes=True,
    )


@transaction.atomic
def configure(*, workspace, actor, data, setting=None):
    """Save workload settings; setting limits the save to one or more fields."""
    require_manager(workspace, actor)
    flags = [
        "workload_enabled",
        "workload_checkin_enabled",
        "workload_members_included",
        "workload_pms_included",
    ]
    fields = list(flags)
    interval_field = "workload_checkin_interval_days"
    if setting is not None:
        fields = [setting] if isinstance(setting, str) else list(setting)
        for field in fields:
            if field != interval_field and (
                field not in flags or data.get(field) not in {None, "on"}
            ):
                raise ValidationError(_("Invalid workload setting."))
    elif interval_field in data:
        fields.append(interval_field)
    interval = None
    if interval_field in fields:
        raw = str(data.get(interval_field, ""))
        if (
            not raw.isascii() or not raw.isdecimal() or len(raw) > 3
            or not 1 <= int(raw) <= 365
        ):
            raise ValidationError(_("Choose a whole number of days between 1 and 365."))
        interval = int(raw)
    workspace = Workspace.objects.select_for_update().get(pk=workspace.pk)
    before = snapshot(workspace, fields)
    # A setting only changes its own field, never another setting's pending draft.
    for field in fields:
        setattr(workspace, field, interval if field == interval_field else data.get(field) == "on")
    workspace.save(update_fields=fields)
    log_activity(
        workspace=workspace,
        actor=actor,
        action="workload_settings.updated",
        entity=workspace,
        changes=change_set(before, snapshot(workspace, fields)),
        skip_empty_changes=True,
    )
    created_categories = []
    if (
        workspace.workload_enabled
        and not WorkloadCategory.objects.filter(workspace=workspace).exists()
    ):
        for order, (name, projects) in enumerate(
            [
                (_("Maintenance"), False),
                (_("Project work"), True),
                (_("Meetings"), False),
            ]
        ):
            created_categories.append(
                WorkloadCategory.objects.create(
                    workspace=workspace,
                    name=name,
                    order=order,
                    supports_projects=projects,
                )
            )
    return created_categories


@transaction.atomic
def configure_category(*, workspace, actor, data):
    require_manager(workspace, actor)
    Workspace.objects.select_for_update().get(pk=workspace.pk)
    name = str(data.get("name", "")).strip()
    if not name or len(name) > 100:
        raise ValidationError(_("Category name must contain 1 to 100 characters."))
    category_id = data.get("category_id")
    category = (
        WorkloadCategory.objects.filter(workspace=workspace, pk=category_id).first()
        if category_id
        else None
    )
    if category_id and category is None:
        raise ValidationError(_("Category not found in this workspace."))
    duplicate = WorkloadCategory.objects.filter(workspace=workspace, name=name)
    if category:
        duplicate = duplicate.exclude(pk=category.pk)
    if duplicate.exists():
        raise ValidationError(_("A category with this name already exists."))
    created = category is None
    category = category or WorkloadCategory(
        workspace=workspace,
        order=WorkloadCategory.objects.filter(workspace=workspace).count(),
    )
    audited = ["name", "active", "supports_projects"]
    before = snapshot(category, audited)
    category.name = name
    category.active = data.get("active") == "on"
    category.supports_projects = data.get("supports_projects") == "on"
    category.save()
    after = snapshot(category, audited)
    log_activity(
        workspace=workspace,
        actor=actor,
        action="workload_category.created" if created else "workload_category.updated",
        entity=category,
        entity_label=category.name,
        changes=created_changes(after) if created else change_set(before, after),
        skip_empty_changes=not created,
    )
    return category


@transaction.atomic
def reorder_categories(*, workspace, actor, category_ids):
    """Put every category of the workspace, archived ones included, in order."""
    require_manager(workspace, actor)
    Workspace.objects.select_for_update().get(pk=workspace.pk)
    categories = {
        c.id: c for c in WorkloadCategory.objects.select_for_update().filter(workspace=workspace)
    }
    requested = [int(i) for i in category_ids]
    if len(set(requested)) != len(requested) or set(requested) != set(categories):
        raise ValidationError(_("List every category of this workspace exactly once."))
    changes = {}
    changed = []
    for position, category_id in enumerate(requested):
        category = categories[category_id]
        if category.order != position:
            changes[category.name] = {"from": category.order, "to": position}
            category.order = position
            changed.append(category)
    WorkloadCategory.objects.bulk_update(changed, ["order"])
    log_activity(
        workspace=workspace,
        actor=actor,
        action="workload_category.reordered",
        entity_type="workload_categories",
        entity_label="workload categories",
        changes=changes,
        skip_empty_changes=True,
    )
    return [categories[category_id] for category_id in requested]


def percentage(value):
    value = str(value or "0")
    if (
        len(value) > 3
        or not value.isascii()
        or not value.isdecimal()
        or not 0 <= int(value) <= 100
    ):
        raise ValidationError(_("Percentages must be whole numbers between 0 and 100."))
    return int(value)


@transaction.atomic
def submit(*, workspace, user, data=None, review=False, checkin=False):
    # Serialize with configuration changes and submissions for this workspace.
    workspace = Workspace.objects.select_for_update().get(pk=workspace.pk)
    membership = (
        Membership.objects.select_related("workspace")
        .filter(workspace=workspace, user=user)
        .first()
    )
    if not participates(membership):
        raise PermissionDenied
    if review:
        previous = (
            WorkloadReport.objects.filter(workspace=workspace, user=user)
            .prefetch_related("allocations__projects")
            .first()
        )
        if previous is None:
            raise ValidationError(_("Submit an estimate before reviewing it."))
        if not can_review(workspace, previous):
            raise ValidationError(
                _("Your categories changed since your last report. Submit a fresh estimate.")
            )
        project_ids = {
            p.project_id
            for a in previous.allocations.all()
            for p in a.projects.all()
            if p.project_id is not None
        }
        available_ids = set(
            Project.objects.select_for_update()
            .filter(
                workspace=workspace,
                id__in=project_ids,
            )
            .values_list("id", flat=True)
        )
        report = WorkloadReport.objects.create(
            workspace=workspace, user=user, user_label=user.get_username()
        )
        for old in previous.allocations.all():
            allocation = WorkloadAllocation.objects.create(
                report=report,
                category_id=old.category_id,
                category_label=old.category_label,
                supports_projects=old.supports_projects,
                percentage=old.percentage,
            )
            for project in old.projects.all():
                WorkloadProjectAllocation.objects.create(
                    allocation=allocation,
                    project_id=project.project_id
                    if project.project_id in available_ids
                    else None,
                    project_label=project.project_label,
                    percentage=project.percentage,
                )
        _clear_snooze(membership)
        return report

    data = data or {}
    categories = list(WorkloadCategory.objects.filter(workspace=workspace, active=True))
    projects = list(
        Project.objects.select_for_update().filter(
            workspace=workspace, completed_at__isnull=True
        )
    )
    allowed = {f"category_{c.id}" for c in categories}
    allowed.update(
        f"project_{c.id}_{p.id}"
        for c in categories
        if c.supports_projects
        for p in projects
    )
    if any(
        key.startswith(("category_", "project_")) and key not in allowed for key in data
    ):
        raise ValidationError(
            _(
                "Category or project is unavailable in this workspace. Reload and try again."
            )
        )
    if checkin:
        if any(data.get(f"category_{c.id}", "") == "" for c in categories):
            raise ValidationError(_("Enter a percentage for every category."))
        if any(
            data.get(f"project_{c.id}_{p.id}", "") == ""
            for c in categories if c.supports_projects
            for p in projects
            if data.get(f"selected_project_{c.id}_{p.id}") == "on"
        ):
            raise ValidationError(_("Enter a percentage for each selected project, or remove it."))
    values = {key: percentage(data.get(key)) for key in allowed}
    if sum(values[f"category_{c.id}"] for c in categories) != 100:
        raise ValidationError(_("Category allocations must total 100%."))
    for c in categories:
        if (
            c.supports_projects
            and sum(values[f"project_{c.id}_{p.id}"] for p in projects)
            > values[f"category_{c.id}"]
        ):
            raise ValidationError(
                _("Project allocations cannot exceed their category percentage.")
            )
    report = WorkloadReport.objects.create(
        workspace=workspace, user=user, user_label=user.get_username()
    )
    for c in categories:
        allocation = WorkloadAllocation.objects.create(
            report=report,
            category=c,
            category_label=c.name,
            supports_projects=c.supports_projects,
            percentage=values[f"category_{c.id}"],
        )
        if c.supports_projects:
            for p in projects:
                value = values[f"project_{c.id}_{p.id}"]
                if value:
                    WorkloadProjectAllocation.objects.create(
                        allocation=allocation,
                        project=p,
                        project_label=p.name,
                        percentage=value,
                    )
    _clear_snooze(membership)
    return report


def _clear_snooze(membership):
    # Any report, from the check-in or not, clears a snooze.
    if membership.workload_snoozed_until is not None:
        membership.workload_snoozed_until = None
        membership.save(update_fields=["workload_snoozed_until"])
