"""Write operations for people (team members)."""

from django.db import transaction

from actions.activity import change_set, created_changes, deleted_changes, log_activity, snapshot
from data.models import Invitation, Membership, Person, WorkspaceRole


class LastManagerError(Exception):
    """Raised when a role change would leave a workspace without a manager."""


def _person_values(person: Person) -> dict:
    values = snapshot(person, ["name"])
    values["teams"] = list(person.teams.order_by("name", "id").values_list("name", flat=True))
    return values


def create_person(*, workspace, name: str, actor=None) -> Person:
    person = Person.objects.create(workspace=workspace, name=name.strip() or "Unnamed")
    log_activity(
        workspace=workspace,
        actor=actor,
        action="person.created",
        entity=person,
        changes=created_changes(_person_values(person)),
    )
    return person


def update_person(*, workspace, person_id: int, name: str, actor=None) -> Person | None:
    try:
        p = Person.objects.get(id=person_id, workspace=workspace)
    except Person.DoesNotExist:
        return None
    before = snapshot(p, ["name"])
    p.name = name.strip() or p.name
    p.save()
    log_activity(
        workspace=workspace,
        actor=actor,
        action="person.updated",
        entity=p,
        changes=change_set(before, snapshot(p, ["name"])),
        skip_empty_changes=True,
    )
    return p


def delete_person(*, workspace, person_id: int, actor=None) -> bool:
    person = Person.objects.filter(id=person_id, workspace=workspace).prefetch_related("teams").first()
    if person is None:
        return False
    values = _person_values(person)
    label = person.name
    entity_id = person.id
    person.delete()
    log_activity(
        workspace=workspace,
        actor=actor,
        action="person.deleted",
        entity_type="person",
        entity_id=entity_id,
        entity_label=label,
        changes=deleted_changes(values),
    )
    return True


def set_person_role(*, workspace, person_id: int, role: str, actor=None) -> Membership | None:
    if role not in WorkspaceRole.values:
        return None

    person = Person.objects.filter(
        id=person_id, workspace=workspace, user__isnull=False
    ).select_related("user").first()
    if person is None:
        return None

    membership = Membership.objects.filter(workspace=workspace, user_id=person.user_id).first()
    if membership is None:
        return None
    return set_membership_role(
        workspace=workspace, membership_id=membership.pk, role=role, actor=actor,
    )


def set_membership_role(*, workspace, membership_id: int, role: str, actor=None):
    """Change a membership even without a Person, preserving last-PM protection."""
    if role not in WorkspaceRole.values:
        return None
    with transaction.atomic():
        memberships = list(
            Membership.objects.select_for_update().filter(workspace=workspace)
        )
        membership = next(
            (item for item in memberships if item.pk == membership_id), None
        )
        if membership is None:
            return None
        if membership.role == role:
            return membership
        if (
            membership.role == WorkspaceRole.PM
            and role == WorkspaceRole.MEMBER
            and sum(item.role == WorkspaceRole.PM for item in memberships) == 1
        ):
            raise LastManagerError

        person = Person.objects.filter(workspace=workspace, user_id=membership.user_id).first()
        old_role = membership.get_role_display()
        membership.role = role
        membership.save(update_fields=["role"])
        log_activity(
            workspace=workspace,
            actor=actor,
            action="person.updated" if person else "membership.updated",
            entity=person or membership,
            changes={
                "role": {
                    "from": old_role,
                    "to": membership.get_role_display(),
                }
            },
        )
        return membership


class PersonHasAccount(Exception):
    """Raised when inviting a person who already has an account."""


@transaction.atomic
def issue_person_invite(*, workspace, person_id: int, actor=None) -> Invitation:
    """Issue a fresh single-use link, revoking any earlier link for the person."""
    person = Person.objects.select_for_update().get(id=person_id, workspace=workspace)
    if person.user_id is not None:
        raise PersonHasAccount
    person.invitations.all().delete()
    inv = Invitation.objects.create(workspace=workspace, person=person)
    log_activity(
        workspace=workspace,
        actor=actor,
        action="person.invited",
        entity=person,
        changes=created_changes({"person": person.name}),
        metadata={"invitation_id": inv.id},
    )
    return inv


def usable_invitation(token: str) -> Invitation | None:
    """The unexpired invitation for token whose person has no account yet."""
    inv = (
        Invitation.objects.select_related("workspace", "person")
        .filter(token=token, person__isnull=False, person__user__isnull=True)
        .first()
    )
    if inv is None or inv.is_expired:
        return None
    return inv


@transaction.atomic
def accept_invitation(*, token: str, user) -> Membership | None:
    """Join the invitation's workspace as a member, linked to its person.

    Returns None when the link is no longer usable or the account is already
    a member of the workspace. The link is used up on success.
    """
    inv = usable_invitation(token)
    if inv is None:
        return None
    person = Person.objects.select_for_update().get(pk=inv.person_id)
    if person.user_id is not None:
        return None
    if Membership.objects.filter(user=user, workspace=inv.workspace).exists():
        return None
    membership = Membership.objects.create(user=user, workspace=inv.workspace, role=WorkspaceRole.MEMBER)
    person.user = user
    person.save(update_fields=["user"])
    inv.delete()
    log_activity(
        workspace=inv.workspace,
        actor=user,
        action="person.joined",
        entity=person,
        changes={"account": {"to": user.get_username()}},
    )
    return membership
