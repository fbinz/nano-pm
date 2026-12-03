import django.db.models.deletion
from django.db import migrations, models


def copy_links(apps, schema_editor):
    """Each linked milestone's task now points at it instead."""
    Milestone = apps.get_model("data", "Milestone")
    Task = apps.get_model("data", "Task")
    for milestone_id, task_id in Milestone.objects.exclude(task=None).values_list("id", "task_id"):
        Task.objects.filter(pk=task_id).update(milestone_link=milestone_id)


def copy_links_back(apps, schema_editor):
    """Keep one task per milestone: the one ending last."""
    Milestone = apps.get_model("data", "Milestone")
    Task = apps.get_model("data", "Task")
    for task in Task.objects.exclude(milestone_link=None).order_by("end", "id"):
        Milestone.objects.filter(pk=task.milestone_link_id).update(task=task.pk)


class Migration(migrations.Migration):

    dependencies = [
        ("data", "0041_notification_audience"),
    ]

    operations = [
        migrations.AddField(
            model_name="task",
            name="milestone_link",
            field=models.ForeignKey(
                blank=True, null=True, on_delete=django.db.models.deletion.SET_NULL,
                related_name="+", to="data.milestone",
            ),
        ),
        migrations.RunPython(copy_links, copy_links_back),
        migrations.RemoveField(model_name="milestone", name="task"),
        migrations.RenameField(model_name="task", old_name="milestone_link", new_name="milestone"),
        migrations.AlterField(
            model_name="task",
            name="milestone",
            field=models.ForeignKey(
                blank=True, null=True, on_delete=django.db.models.deletion.SET_NULL,
                related_name="tasks", to="data.milestone",
            ),
        ),
    ]
