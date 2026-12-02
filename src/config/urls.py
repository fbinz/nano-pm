from django.conf import settings
from django.contrib import admin
from django.contrib.auth import authenticate, get_user_model, login, views as auth_views
from django.core.management import call_command
from django.db import OperationalError, connection, transaction
from django.http import HttpRequest, HttpResponse
from django.shortcuts import redirect, render
from django.urls import path, include
from django.utils.translation import gettext as _
from django.views.decorators.csrf import csrf_exempt
from django.views.i18n import JavaScriptCatalog

from actions.manage_people import accept_invitation, usable_invitation
from data.models import Membership
from interfaces.mcp import oauth
from interfaces.mcp.server import endpoint as mcp_endpoint


@csrf_exempt
def __test_reset__(request):
    """Reset DB to the seeded fixture. Used by the Playwright suite."""
    call_command("seed_data")
    return HttpResponse(status=204)


def healthz(request):
    """Liveness + readiness for CapRover / load balancers.

    Pings the DB with a one-row SELECT — cheap, but catches the common
    failure modes (volume not mounted, file permissions, WAL lock stuck).
    Returns 200 OK on success, 503 with the error class name on failure.
    No auth, no CSRF, no DB session writes.
    """
    try:
        with connection.cursor() as c:
            c.execute("SELECT 1")
            c.fetchone()
    except OperationalError as e:
        return HttpResponse(f"db: {type(e).__name__}", status=503, content_type="text/plain")
    return HttpResponse("ok", content_type="text/plain")


def invite_accept(request: HttpRequest, token: str):
    """Join a workspace through a single-use invitation link.

    A new account registers here; an existing account either joins with one
    click while signed in or signs in on this page. Either way the account
    is linked to the invited person (specs/workspace.allium,
    InviteeJoinsWorkspace).
    """
    inv = usable_invitation(token)
    if inv is None:
        return HttpResponse(_("Invalid or expired invite link."), status=404)

    def page(error=None, status=200):
        signed_in = request.user.is_authenticated
        return render(request, "accounts/invite.html", {
            "workspace_name": inv.workspace.name,
            "person_name": inv.person.name,
            "signed_in": signed_in,
            "already_member": signed_in and Membership.objects.filter(
                user=request.user, workspace=inv.workspace,
            ).exists(),
            "error": error,
        }, status=status)

    if request.method == "GET":
        return page()

    action = request.POST.get("action", "register")
    if action == "join":
        if not request.user.is_authenticated:
            return page()
        user = request.user
    elif action == "signin":
        user = authenticate(
            request,
            username=request.POST.get("username", "").strip(),
            password=request.POST.get("password", ""),
        )
        if user is None:
            return page(_("Wrong username or password."), status=400)
    else:
        User = get_user_model()
        username = request.POST.get("username", "").strip()
        password = request.POST.get("password", "")
        if not username or not password:
            return page(_("Username and password are required."), status=400)
        if User.objects.filter(username=username).exists():
            return page(_("That username is already taken."), status=400)
        user = None

    with transaction.atomic():
        if user is None:
            user = get_user_model().objects.create_user(username=username, password=password)
        membership = accept_invitation(token=token, user=user)
        if membership is None:
            transaction.set_rollback(True)
    if membership is None:
        if Membership.objects.filter(user=user, workspace=inv.workspace).exists():
            return page(_("You are already a member of this workspace."), status=409)
        return HttpResponse(_("Invalid or expired invite link."), status=404)
    if request.user != user:
        login(request, user, backend="django.contrib.auth.backends.ModelBackend")
    request.session["active_workspace_id"] = inv.workspace_id
    return redirect("/")


urlpatterns = [
    path("healthz", healthz, name="healthz"),
    path("mcp", mcp_endpoint, name="mcp"),
    path("oauth/", include("interfaces.mcp.oauth_urls")),
    path(".well-known/oauth-protected-resource/<path:resource_path>", oauth.resource_metadata),
    path(".well-known/oauth-authorization-server/<path:issuer_path>", oauth.server_metadata),
    path("accounts/mcp/", oauth.connections, name="mcp_connections"),
    path("admin/", admin.site.urls),
    path(
        "accounts/login/",
        auth_views.LoginView.as_view(template_name="accounts/login.html"),
        name="login",
    ),
    path("accounts/logout/", auth_views.LogoutView.as_view(), name="logout"),
    # set_language view — POST {language, next} to switch the active locale
    # (persisted in the language cookie / session). Powers the sidebar switcher.
    path("i18n/", include("django.conf.urls.i18n")),
    # Serves the djangojs message catalog as a JS module exposing gettext()
    # for client-side strings in static/js/nano.js.
    path("jsi18n/", JavaScriptCatalog.as_view(), name="javascript-catalog"),
    path("invite/<str:token>/", invite_accept, name="invite_accept"),
    path("", include("interfaces.web")),
]

# `/__reset__/` is mounted ONLY when DJANGO_ENABLE_TEST_RESET is set. With it
# off (the default), the URL doesn't resolve at all — production gets a 404
# instead of relying on a runtime gate that DEBUG=True could accidentally
# bypass.
if settings.ENABLE_TEST_RESET:
    urlpatterns.insert(
        0, path("__reset__/", __test_reset__, name="__test_reset__")
    )
