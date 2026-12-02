"""URL routing for the Gantt chart."""

from django.urls import path

from .pages import index, zoom_set, sidebar_width_set
from .tasks import (
    task_detail, task_popover, task_update, task_move, task_move_many,
    task_resize_start, task_resize_end, task_create, task_delete_view,
)
from .milestones import (
    milestone_popover, milestone_update_view, milestone_delete_view,
    milestone_move, milestone_create, milestone_pending_reason,
)
from .dependencies import dep_add, dep_delete
from .projects import (
    project_create, project_detail, project_popover, project_update, project_move, project_reorder,
    project_move_workspace, project_delete, project_toggle_collapse, set_all_collapsed,
    project_toggle_completed, toggle_show_completed,
)
from .resources import (
    resource_index, person_toggle_collapse, set_all_people_collapsed,
    toggle_status_filter, toggle_team_filter, clear_team_filter,
)
from .people import (
    people_page, people_invite_link, people_create, people_update, people_delete,
    person_role_update, person_teams_update, team_create, team_update, team_delete,
)
from .project_workspace import project_new, project_phase, project_journal, project_journal_edit, project_journal_delete, project_reply, project_resolve
from .workspaces import (
    workspace_switch, workspace_create, workspace_rename, workspace_delete, workspace_settings,
    public_roadmap, public_roadmap_update, public_roadmap_regenerate,
)
from .activity import activity_page
from .profile import profile, ProfilePasswordChangeView
from .teams_notifications import delivery_retry, teams_settings, roadmap_subscription
from . import gitlab

from .workload import (
    settings as workload_settings, my_workload, legacy_my_workload, save as workload_save,
    workload_overview, person_participation, category_update, category_create, category_move,
    participation_update, setting_update, checkin_snooze,
)

urlpatterns = [
    path("workspaces/gitlab/", gitlab.settings, name="gitlab_settings"),
    path("projects/<int:project_id>/gitlab/", gitlab.project_settings, name="gitlab_project_settings"),
    path("projects/<int:project_id>/gitlab/toggle/", gitlab.toggle_overlay, name="gitlab_toggle_overlay"),
    path("gitlab/issues/<int:issue_id>/move/", gitlab.issue_transfer, name="gitlab_issue_transfer"),
    path("workspaces/settings/", workspace_settings, name="workspace_settings"),
    path("workspaces/settings/people/", workspace_settings,
         {"section": "people"}, name="workspace_settings_people"),
    path("workspaces/settings/workload/", workspace_settings,
         {"section": "workload"}, name="workspace_settings_workload"),
    path("workspaces/settings/integrations/", workspace_settings,
         {"section": "integrations"}, name="workspace_settings_integrations"),
    path("workspaces/settings/teams/", teams_settings, name="workspace_settings_teams"),
    path("workspaces/settings/teams/deliveries/<int:delivery_id>/retry/", delivery_retry,
         name="teams_delivery_retry"),
    path("workspaces/settings/sharing/", workspace_settings,
         {"section": "sharing"}, name="workspace_settings_sharing"),
    path("workspaces/workload/", workload_settings, name="workload_settings"),
    path("workspaces/workload/settings/<str:setting>/", setting_update,
         name="workload_setting_update"),
    path("workspaces/workload/participation/<int:membership_id>/", participation_update,
         name="workload_participation_update"),
    path("workspaces/workload/categories/", category_create, name="workload_category_create"),
    path("workspaces/workload/categories/<int:category_id>/move/", category_move,
         name="workload_category_move"),
    path("workspaces/workload/categories/<int:category_id>/", category_update,
         name="workload_category_update"),
    path("workload/", legacy_my_workload, name="legacy_my_workload"),
    path("workload/save/", workload_save, name="legacy_workload_save"),
    path("workload/overview/", workload_overview, name="workload_overview"),
    path("people/<int:person_id>/workload/", person_participation,
         name="person_workload_participation"),
    path("", index, name="gantt_index"),
    path("profile/", profile, name="profile"),
    path("profile/workload/", my_workload, name="my_workload"),
    path("profile/workload/save/", workload_save, name="workload_save"),
    path("profile/workload/check-in/snooze/", checkin_snooze, name="workload_checkin_snooze"),
    path("accounts/password/change/", ProfilePasswordChangeView.as_view(), name="password_change"),
    path("roadmap/<slug:token>/", public_roadmap, name="public_roadmap"),
    path("roadmap/<slug:token>/projects/<int:project_id>/follow/", roadmap_subscription, name="roadmap_subscription"),
    path("workspaces/teams/", teams_settings, {"legacy": True}, name="teams_settings"),
    path("zoom/", zoom_set, name="zoom_set"),
    path("ui/sidebar-width/", sidebar_width_set, name="sidebar_width_set"),
    # Tasks
    path("tasks/<int:task_id>/",               task_detail,         name="task_detail"),
    path("tasks/<int:task_id>/popover/",       task_popover,        name="task_popover"),
    path("tasks/<int:task_id>/update/",        task_update,         name="task_update"),
    path("tasks/<int:task_id>/move/",          task_move,           name="task_move"),
    path("tasks/move-many/",                    task_move_many,      name="task_move_many"),
    path("tasks/<int:task_id>/resize/start/",  task_resize_start,   name="task_resize_start"),
    path("tasks/<int:task_id>/resize/end/",    task_resize_end,     name="task_resize_end"),
    path("tasks/create/",                       task_create,         name="task_create"),
    path("tasks/<int:task_id>/delete/",        task_delete_view,    name="task_delete"),
    # Milestones
    path("milestones/<int:milestone_id>/popover/", milestone_popover,     name="milestone_popover"),
    path("milestones/<int:milestone_id>/update/",  milestone_update_view, name="milestone_update"),
    path("milestones/<int:milestone_id>/delete/",  milestone_delete_view, name="milestone_delete"),
    path("milestones/<int:milestone_id>/move/",    milestone_move,        name="milestone_move"),
    path("milestones/<int:milestone_id>/pending-reason/", milestone_pending_reason, name="milestone_pending_reason"),
    path("projects/<int:project_id>/milestones/",  milestone_create,      name="milestone_create"),
    # Dependencies
    path("dependencies/",                                            dep_add,    name="dep_add"),
    path("dependencies/<int:predecessor_id>/<int:successor_id>/delete/",
                                                                     dep_delete, name="dep_delete"),
    # Projects
    path("projects/",                                project_create,   name="project_create"),
    path("projects/new/", project_new, name="project_new"),
    path("projects/<int:project_id>/phase/", project_phase, name="project_phase"),
    path("projects/<int:project_id>/journal/", project_journal, name="project_journal"),
    path("projects/<int:project_id>/journal/<int:entry_id>/edit/", project_journal_edit, name="project_journal_edit"),
    path("projects/<int:project_id>/journal/<int:entry_id>/delete/", project_journal_delete, name="project_journal_delete"),
    path("projects/<int:project_id>/journal/<int:entry_id>/reply/", project_reply, name="project_reply"),
    path("projects/<int:project_id>/journal/<int:entry_id>/resolve/", project_resolve, name="project_resolve"),
    path("projects/<int:project_id>/",                project_detail,   name="project_detail"),
    path("projects/<int:project_id>/popover/",       project_popover,  name="project_popover"),
    path("projects/<int:project_id>/update/",        project_update,   name="project_update"),
    path("projects/<int:project_id>/move/",          project_move,     name="project_move"),
    path("projects/reorder/",                        project_reorder,  name="project_reorder"),
    path("projects/<int:project_id>/move-workspace/", project_move_workspace, name="project_move_workspace"),
    path("projects/<int:project_id>/delete/",        project_delete,   name="project_delete"),
    path("projects/<int:project_id>/set-completed/",  project_toggle_completed, name="project_set_completed"),
    path("projects/toggle-completed/",               toggle_show_completed,  name="toggle_show_completed"),
    path("projects/<int:project_id>/toggle-collapse/",
                                                     project_toggle_collapse, name="project_toggle_collapse"),
    path("projects/set-collapsed/",                  set_all_collapsed,       name="set_all_collapsed"),
    # Resource view
    path("resources/",                               resource_index,          name="resource_index"),
    path("resources/people/<int:person_id>/toggle-collapse/",
                                                     person_toggle_collapse,  name="person_toggle_collapse"),
    path("resources/people/set-collapsed/",          set_all_people_collapsed, name="set_all_people_collapsed"),
    path("resources/toggle-status/",                 toggle_status_filter,     name="toggle_status_filter"),
    # People
    path("people/",                                  people_page,      name="people_page"),
    path("activity/",                                activity_page,    name="activity_page"),
    path("people/create/",                           people_create,    name="people_create"),
    path("people/<int:person_id>/invite-link/",      people_invite_link, name="people_invite_link"),
    path("people/<int:person_id>/update/",           people_update,    name="people_update"),
    path("people/<int:person_id>/role/",             person_role_update, name="person_role_update"),
    path("people/<int:person_id>/teams/",            person_teams_update, name="person_teams_update"),
    path("people/<int:person_id>/delete/",           people_delete,    name="people_delete"),
    # Teams
    path("teams/toggle-filter/",                     toggle_team_filter, name="toggle_team_filter"),
    path("teams/clear-filter/",                      clear_team_filter, name="clear_team_filter"),
    path("teams/create/",                            team_create,      name="team_create"),
    path("teams/<int:team_id>/update/",              team_update,      name="team_update"),
    path("teams/<int:team_id>/delete/",              team_delete,      name="team_delete"),
    # Workspaces
    path("workspaces/",                              workspace_create, name="workspace_create"),
    path("workspaces/rename/",                       workspace_rename, name="workspace_rename"),
    path("workspaces/delete/",                       workspace_delete, name="workspace_delete"),
    path("workspaces/<int:workspace_id>/switch/",    workspace_switch, name="workspace_switch"),
    path("workspaces/public-roadmap/",               public_roadmap_update, name="public_roadmap_update"),
    path("workspaces/public-roadmap/regenerate/",    public_roadmap_regenerate, name="public_roadmap_regenerate"),
]
