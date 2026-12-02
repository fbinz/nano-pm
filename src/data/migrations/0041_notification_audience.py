from django.db import migrations, models


def audience_from_batch(apps, schema_editor):
    """Pending changes name their summary's project as audience.

    Recipients were snapshotted when each change was recorded; they are now
    resolved when the summary is sent, from the audience's followers. The
    old snapshot is kept as followers_at_change for deleted projects.
    """
    NotificationChange = apps.get_model("data", "NotificationChange")
    for change in NotificationChange.objects.select_related("batch"):
        change.audience = [change.batch.project_key]
        change.save(update_fields=["audience"])


class Migration(migrations.Migration):

    dependencies = [
        ('data', '0040_invitation_expiry'),
    ]

    operations = [
        migrations.RemoveField(
            model_name='notificationchange',
            name='events',
        ),
        migrations.RenameField(
            model_name='notificationchange',
            old_name='recipients',
            new_name='followers_at_change',
        ),
        migrations.AddField(
            model_name='notificationchange',
            name='audience',
            field=models.JSONField(default=list),
        ),
        migrations.RunPython(audience_from_batch, migrations.RunPython.noop),
    ]
