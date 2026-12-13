"""
API integration tests, mocked Mealie backend and database.

All Mealie HTTP calls and database I/O are replaced with lightweight fakes
so tests run offline, without a real Mealie instance or SQLite file.
The FastAPI app runs in-process via httpx.ASGITransport.
"""

import re

import pytest
import pytest_asyncio
from contextlib import ExitStack
from cryptography.fernet import Fernet
from unittest.mock import AsyncMock, MagicMock, patch
from fastapi import HTTPException
from httpx import AsyncClient, ASGITransport, HTTPStatusError

import routers.settings as _settings_mod
import routers.mealplan as _mealplan_mod
import routers.recipes as _recipes_mod
from main import app
from utils import rate_limiter, require_slug, require_uuid, safe_redirect_path

# Test constants 

RECIPE_UUID = "11111111-1111-1111-1111-111111111111"
ACTION_UUID = "22222222-2222-2222-2222-222222222222"
MEALIE_URL = "http://mealie.local"
API_TOKEN = "test-token"

SAMPLE_RECIPE = {
    "id": RECIPE_UUID,
    "slug": "pasta-bake",
    "name": "Pasta Bake",
    "description": "Tasty",
}
SAMPLE_ENTRY = {
    "id": 42,
    "date": "2025-06-01",
    "entryType": "dinner",
    "recipe": {"id": RECIPE_UUID, "slug": "pasta-bake", "name": "Pasta Bake"},
}

# Fake database helpers


class _FakeCursor:
    def __init__(self, rows=()):
        self._rows = list(rows)

    async def fetchall(self):
        return self._rows

    async def fetchone(self):
        return self._rows[0] if self._rows else None


class _FakeExecute:
    """Supports both `await db.execute(sql)` and `async with db.execute(sql) as cur:`."""

    def __init__(self, rows=()):
        self._rows = rows

    def __await__(self):
        async def _r():
            return _FakeCursor(self._rows)

        return _r().__await__()

    async def __aenter__(self):
        return _FakeCursor(self._rows)

    async def __aexit__(self, *_):
        return False


class _FakeDB:
    def __init__(self, rows=(), count=0):
        self._rows = rows
        self._count = count
        self.committed = False

    def execute(self, sql="", params=()):
        # cache_refresh endpoint calls COUNT(*) to report how many recipes are cached
        if "COUNT(*)" in str(sql):
            return _FakeExecute([(self._count,)])
        return _FakeExecute(self._rows)

    async def commit(self):
        self.committed = True

@pytest.fixture(autouse=True)
def _reset_state():
    """Reset module-level caches / rate-limiter state between tests."""
    _settings_mod._status_cache = {}
    _settings_mod._status_cached_at = 0.0
    _mealplan_mod._mealplan_cache.clear()
    _mealplan_mod._mealplan_cached_at.clear()
    _mealplan_mod._mealplan_revalidating.clear()
    rate_limiter._buckets.clear()
    _recipes_mod.clear_rating_cache()


@pytest_asyncio.fixture
async def client():
    """FastAPI test client with all external I/O mocked."""
    with (
        patch("main.init_db", new_callable=AsyncMock),
        patch("main.warm_cache_if_needed", new_callable=AsyncMock),
        patch("main.close_db", new_callable=AsyncMock),
        patch("main.close_http_client", new_callable=AsyncMock),
        patch("config._get_or_create_key", return_value=Fernet.generate_key()),
        patch("config.REQUIRE_AUTH", False),
        patch("middleware.REQUIRE_AUTH", False),
    ):
        async with AsyncClient(
            transport=ASGITransport(app=app), base_url="http://test"
        ) as ac:
            yield ac


def _creds_ctx(url=MEALIE_URL, token=API_TOKEN):
    """Return an ExitStack that patches get_credentials everywhere it's imported."""
    stack = ExitStack()
    for target in (
        "mealie.get_credentials",
        "routers.settings.get_credentials",
        "routers.recipes.get_credentials",
        "routers.mealplan.get_credentials",
    ):
        stack.enter_context(patch(target, return_value=(url, token)))
    return stack




class TestStatus:
    async def test_unconfigured(self, client):
        with patch("routers.settings.get_credentials", return_value=(None, None)):
            r = await client.get("/api/status")
        assert r.status_code == 200
        data = r.json()
        assert data["configured"] is False
        assert data["mealie_reachable"] is False

    async def test_configured_reachable(self, client):
        with (
            patch("routers.settings.get_credentials", return_value=(MEALIE_URL, API_TOKEN)),
            patch("routers.settings.mealie_get", new=AsyncMock(return_value={"version": "1.12.0"})),
        ):
            r = await client.get("/api/status")
        assert r.status_code == 200
        data = r.json()
        assert data["configured"] is True
        assert data["mealie_reachable"] is True
        assert data["version"] == "1.12.0"

    async def test_configured_unreachable(self, client):
        from fastapi import HTTPException

        with (
            patch("routers.settings.get_credentials", return_value=(MEALIE_URL, API_TOKEN)),
            patch("routers.settings.mealie_get", side_effect=HTTPException(502, "down")),
        ):
            r = await client.get("/api/status")
        assert r.status_code == 200
        data = r.json()
        assert data["configured"] is True
        assert data["mealie_reachable"] is False




class TestConfig:
    async def test_get_config(self, client):
        with patch("routers.settings.get_credentials", return_value=(MEALIE_URL, API_TOKEN)):
            r = await client.get("/api/config")
        assert r.status_code == 200
        assert r.json()["mealie_url"] == MEALIE_URL

    async def test_get_config_unconfigured(self, client):
        with patch("routers.settings.get_credentials", return_value=(None, None)):
            r = await client.get("/api/config")
        assert r.status_code == 200
        assert r.json()["mealie_url"] == ""

    async def test_post_config_invalid_url_scheme(self, client):
        r = await client.post("/api/config", json={"mealie_url": "ftp://mealie.local", "api_token": "tok"})
        assert r.status_code == 422

    async def test_post_config_not_a_url(self, client):
        r = await client.post("/api/config", json={"mealie_url": "not-a-url", "api_token": "tok"})
        assert r.status_code == 422

    async def test_post_config_docker_mode_blocked(self, client):
        with patch("routers.settings.DOCKER_MODE", True):
            r = await client.post("/api/config", json={"mealie_url": MEALIE_URL, "api_token": "tok"})
        assert r.status_code == 400

    async def test_post_config_success(self, client):
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_resp.raise_for_status = MagicMock()
        mock_http = MagicMock()
        mock_http.get = AsyncMock(return_value=mock_resp)

        with (
            patch("routers.settings.DOCKER_MODE", False),
            patch("routers.settings.get_http_client", new=AsyncMock(return_value=mock_http)),
            patch("routers.settings.get_credentials", return_value=(None, None)),
            patch("routers.settings.write_credentials"),
            patch("routers.settings.encrypt_token", return_value="enc"),
            patch("routers.settings.task_manager"),
        ):
            r = await client.post("/api/config", json={"mealie_url": MEALIE_URL, "api_token": "tok"})
        assert r.status_code == 200
        assert r.json()["ok"] is True

    async def test_post_config_invalid_token(self, client):
        import httpx

        mock_err_resp = MagicMock()
        mock_err_resp.status_code = 401
        mock_http = MagicMock()
        mock_http.get = AsyncMock(side_effect=HTTPStatusError("401", request=MagicMock(), response=mock_err_resp))

        with (
            patch("routers.settings.DOCKER_MODE", False),
            patch("routers.settings.get_http_client", new=AsyncMock(return_value=mock_http)),
            patch("routers.settings.get_credentials", return_value=(None, None)),
        ):
            r = await client.post("/api/config", json={"mealie_url": MEALIE_URL, "api_token": "bad"})
        assert r.status_code == 422
        assert "token" in r.json()["detail"].lower()

class TestSettings:
    async def test_get_defaults(self, client):
        db = _FakeDB()
        with patch("routers.settings.get_db", new=AsyncMock(return_value=db)):
            r = await client.get("/api/settings")
        assert r.status_code == 200
        assert "show_quick_add" in r.json()

    async def test_get_stored_value(self, client):
        import json

        db = _FakeDB(rows=[("show_quick_add", json.dumps(False))])
        with patch("routers.settings.get_db", new=AsyncMock(return_value=db)):
            r = await client.get("/api/settings")
        assert r.status_code == 200
        assert r.json()["show_quick_add"] is False

    async def test_patch(self, client):
        db = _FakeDB()
        with patch("routers.settings.get_db", new=AsyncMock(return_value=db)):
            r = await client.patch("/api/settings", json={"show_quick_add": False})
        assert r.status_code == 200
        assert r.json()["ok"] is True

    async def test_patch_rate_limit(self, client):
        db = _FakeDB()
        with patch("routers.settings.get_db", new=AsyncMock(return_value=db)):
            for _ in range(30):  # 30 is the burst ceiling for the settings rate limiter
                await client.patch("/api/settings", json={"show_quick_add": True})
            r = await client.patch("/api/settings", json={"show_quick_add": True})
        assert r.status_code == 429




class TestMealplan:
    async def test_get(self, client):
        with patch("routers.mealplan.mealie_get", new=AsyncMock(return_value={"items": [SAMPLE_ENTRY]})):
            r = await client.get("/api/mealplan?start_date=2025-06-01&end_date=2025-06-07")
        assert r.status_code == 200
        data = r.json()
        assert len(data) == 1
        assert data[0]["meal_type"] == "dinner"
        assert data[0]["recipe_id"] == RECIPE_UUID

    async def test_get_caches_same_range(self, client):
        mealie_get = AsyncMock(return_value={"items": [SAMPLE_ENTRY]})
        with patch("routers.mealplan.mealie_get", mealie_get):
            r1 = await client.get("/api/mealplan?start_date=2025-06-01&end_date=2025-06-07")
            r2 = await client.get("/api/mealplan?start_date=2025-06-01&end_date=2025-06-07")
        assert r1.json() == r2.json()
        mealie_get.assert_awaited_once()

    async def test_get_caches_different_ranges_separately(self, client):
        mealie_get = AsyncMock(side_effect=lambda url: {"items": [SAMPLE_ENTRY]})
        with patch("routers.mealplan.mealie_get", mealie_get):
            await client.get("/api/mealplan?start_date=2025-06-01&end_date=2025-06-07")
            await client.get("/api/mealplan?start_date=2025-06-08&end_date=2025-06-14")
        assert mealie_get.await_count == 2

    async def test_stale_served_instantly_then_revalidated(self, client):
        mealie_get = AsyncMock(return_value={"items": [SAMPLE_ENTRY]})
        spawned: list = []
        fake_tm = MagicMock()
        fake_tm.spawn = lambda coro: spawned.append(coro) or MagicMock()
        key = ("2025-06-01", "2025-06-07")
        with (
            patch("routers.mealplan.mealie_get", mealie_get),
            patch("routers.mealplan._mealplan_cache", {key: []}),
            patch("routers.mealplan._mealplan_cached_at", {key: 0.0}),
            patch("routers.mealplan.task_manager", fake_tm),
        ):
            r1 = await client.get("/api/mealplan?start_date=2025-06-01&end_date=2025-06-07")
            assert r1.status_code == 200
            assert r1.json() == []  # stale data served immediately, no Mealie block
            assert len(spawned) == 1  # background refresh scheduled
            await spawned[0]  # let revalidation complete
            r2 = await client.get("/api/mealplan?start_date=2025-06-01&end_date=2025-06-07")
            assert len(r2.json()) == 1  # fresh data now served
            assert len(spawned) == 1  # cache fresh, no second spawn
        assert mealie_get.await_count == 1

    async def test_stale_single_flight(self, client):
        mealie_get = AsyncMock(return_value={"items": [SAMPLE_ENTRY]})
        spawned: list = []
        fake_tm = MagicMock()
        fake_tm.spawn = lambda coro: spawned.append(coro) or MagicMock()
        key = ("2025-06-01", "2025-06-07")
        with (
            patch("routers.mealplan.mealie_get", mealie_get),
            patch("routers.mealplan._mealplan_cache", {key: []}),
            patch("routers.mealplan._mealplan_cached_at", {key: 0.0}),
            patch("routers.mealplan.task_manager", fake_tm),
        ):
            await client.get("/api/mealplan?start_date=2025-06-01&end_date=2025-06-07")
            await client.get("/api/mealplan?start_date=2025-06-01&end_date=2025-06-07")
        assert len(spawned) == 1  # concurrent stale requests share one refresh

    async def test_post_updates_cache_in_place(self, client):
        mealie_get = AsyncMock(return_value={"items": []})
        fake_tm = MagicMock()
        with (
            patch("routers.mealplan.mealie_get", mealie_get),
            patch("routers.mealplan.mealie_post", new=AsyncMock(return_value=SAMPLE_ENTRY)),
            patch("routers.mealplan.task_manager", fake_tm),
        ):
            await client.get("/api/mealplan?start_date=2025-06-01&end_date=2025-06-07")
            mealie_get.reset_mock()
            r = await client.post(
                "/api/mealplan",
                json={"date": "2025-06-02", "meal_type": "dinner", "recipe_id": RECIPE_UUID},
            )
            assert r.status_code == 200
            r2 = await client.get("/api/mealplan?start_date=2025-06-01&end_date=2025-06-07")
        assert len(r2.json()) == 1  # mirrored, no blocking Mealie fetch
        assert mealie_get.await_count == 0

    async def test_delete_updates_cache_in_place(self, client):
        mealie_get = AsyncMock(return_value={"items": [SAMPLE_ENTRY]})
        fake_tm = MagicMock()
        with (
            patch("routers.mealplan.mealie_get", mealie_get),
            patch("routers.mealplan.mealie_delete", new=AsyncMock()),
            patch("routers.mealplan.task_manager", fake_tm),
        ):
            await client.get("/api/mealplan?start_date=2025-06-01&end_date=2025-06-07")
            mealie_get.reset_mock()
            r = await client.delete("/api/mealplan/42")
            assert r.status_code == 204
            r2 = await client.get("/api/mealplan?start_date=2025-06-01&end_date=2025-06-07")
        assert r2.json() == []
        assert mealie_get.await_count == 0

    async def test_warm_populates_cache(self, client):
        from datetime import date as _date
        from routers.mealplan import warm_mealplan_cache

        with _creds_ctx(), patch(
            "routers.mealplan.mealie_get", new=AsyncMock(return_value={"items": [SAMPLE_ENTRY]})
        ):
            await warm_mealplan_cache()
        assert _mealplan_mod._mealplan_cache
        key = next(iter(_mealplan_mod._mealplan_cache))
        assert key[0] == _date.today().isoformat()

    async def test_warm_skips_when_unconfigured(self, client):
        from routers.mealplan import warm_mealplan_cache

        mealie_get = AsyncMock(return_value={"items": []})
        with (
            patch("routers.mealplan.get_credentials", return_value=(None, None)),
            patch("routers.mealplan.mealie_get", mealie_get),
        ):
            await warm_mealplan_cache()
        assert not _mealplan_mod._mealplan_cache
        mealie_get.assert_not_awaited()

    async def test_revalidation_does_not_clobber_local_write(self, client):
        mealie_get = AsyncMock(return_value={"items": []})  # Mealie state before the POST landed
        spawned: list = []
        fake_tm = MagicMock()
        fake_tm.spawn = lambda coro: spawned.append(coro) or MagicMock()
        key = ("2025-06-01", "2025-06-07")
        with (
            patch("routers.mealplan.mealie_get", mealie_get),
            patch("routers.mealplan.mealie_post", new=AsyncMock(return_value=SAMPLE_ENTRY)),
            patch("routers.mealplan._mealplan_cache", {key: []}),
            patch("routers.mealplan._mealplan_cached_at", {key: 0.0}),
            patch("routers.mealplan.task_manager", fake_tm),
        ):
            await client.get("/api/mealplan?start_date=2025-06-01&end_date=2025-06-07")
            assert len(spawned) == 1  # revalidation in flight
            r = await client.post(
                "/api/mealplan",
                json={"date": "2025-06-02", "meal_type": "dinner", "recipe_id": RECIPE_UUID},
            )
            assert r.status_code == 200
            await spawned[0]  # in-flight fetch resolves with pre-POST data
            r2 = await client.get("/api/mealplan?start_date=2025-06-01&end_date=2025-06-07")
        assert len(r2.json()) == 1  # new entry survived the stale revalidation

    async def test_config_change_discards_in_flight_revalidation(self, client):
        mealie_get = AsyncMock(return_value={"items": [SAMPLE_ENTRY]})  # old Mealie server
        spawned: list = []
        fake_tm = MagicMock()
        fake_tm.spawn = lambda coro: spawned.append(coro) or MagicMock()
        key = ("2025-06-01", "2025-06-07")
        with (
            patch("routers.mealplan.mealie_get", mealie_get),
            patch("routers.mealplan._mealplan_cache", {key: []}),
            patch("routers.mealplan._mealplan_cached_at", {key: 0.0}),
            patch("routers.mealplan.task_manager", fake_tm),
        ):
            await client.get("/api/mealplan?start_date=2025-06-01&end_date=2025-06-07")
            _mealplan_mod.clear_mealplan_cache()
            await spawned[0]
            assert not _mealplan_mod._mealplan_cache

    async def test_cache_keys_are_capped(self, client):
        from datetime import date as _date, timedelta as _td

        with patch(
            "routers.mealplan.mealie_get", new=AsyncMock(return_value={"items": [SAMPLE_ENTRY]})
        ):
            for i in range(_mealplan_mod._MEALPLAN_MAX_KEYS + 3):
                end = (_date(2025, 7, 1) + _td(days=i)).isoformat()
                await client.get(f"/api/mealplan?start_date=2025-06-01&end_date={end}")
        assert len(_mealplan_mod._mealplan_cache) <= _mealplan_mod._MEALPLAN_MAX_KEYS
        assert len(_mealplan_mod._mealplan_cached_at) <= _mealplan_mod._MEALPLAN_MAX_KEYS

    async def test_get_invalid_date(self, client):
        r = await client.get("/api/mealplan?start_date=not-a-date&end_date=2025-06-07")
        assert r.status_code == 400

    async def test_post(self, client):
        with patch("routers.mealplan.mealie_post", new=AsyncMock(return_value=SAMPLE_ENTRY)):
            r = await client.post(
                "/api/mealplan",
                json={"date": "2025-06-01", "meal_type": "dinner", "recipe_id": RECIPE_UUID},
            )
        assert r.status_code == 200
        assert r.json()["meal_type"] == "dinner"

    async def test_post_dessert(self, client):
        post = AsyncMock(return_value=SAMPLE_ENTRY)
        with patch("routers.mealplan.mealie_post", new=post):
            r = await client.post(
                "/api/mealplan",
                json={"date": "2025-06-01", "meal_type": "dessert", "recipe_id": RECIPE_UUID},
            )
        assert r.status_code == 200
        assert post.call_args.args[1]["entryType"] == "dessert"

    async def test_post_invalid_meal_type(self, client):
        r = await client.post(
            "/api/mealplan",
            json={"date": "2025-06-01", "meal_type": "brunch", "recipe_id": RECIPE_UUID},
        )
        assert r.status_code == 422

    async def test_post_invalid_uuid(self, client):
        r = await client.post(
            "/api/mealplan",
            json={"date": "2025-06-01", "meal_type": "dinner", "recipe_id": "not-a-uuid"},
        )
        assert r.status_code == 422

    async def test_post_invalid_date_format(self, client):
        r = await client.post(
            "/api/mealplan",
            json={"date": "01/06/2025", "meal_type": "dinner", "recipe_id": RECIPE_UUID},
        )
        assert r.status_code == 422

    async def test_delete(self, client):
        with patch("routers.mealplan.mealie_delete", new=AsyncMock(return_value=None)):
            r = await client.delete("/api/mealplan/42")
        assert r.status_code == 204

    async def test_delete_already_gone_in_mealie(self, client):
        """Mealie cascade-deletes the entry when its recipe is deleted; a 404 means success, not failure."""
        with patch("routers.mealplan.mealie_delete", side_effect=HTTPException(404, "not found")):
            r = await client.delete("/api/mealplan/42")
        assert r.status_code == 204

    async def test_delete_other_mealie_error_still_raises(self, client):
        with patch("routers.mealplan.mealie_delete", side_effect=HTTPException(502, "down")):
            r = await client.delete("/api/mealplan/42")
        assert r.status_code == 502

    async def test_delete_invalid_id(self, client):
        r = await client.delete("/api/mealplan/not-an-id")
        assert r.status_code == 400

    async def test_delete_zero_id(self, client):
        r = await client.delete("/api/mealplan/0")
        assert r.status_code == 400




class TestRecipes:
    async def test_list(self, client):
        cached = [{"id": RECIPE_UUID, "name": "Pasta", "slug": "pasta", "image_url": None}]
        with (
            patch("routers.recipes.ensure_cache_fresh", new=AsyncMock()),
            patch("routers.recipes.get_cached_recipes", new=AsyncMock(return_value=cached)),
        ):
            r = await client.get("/api/recipes")
        assert r.status_code == 200
        assert r.json()[0]["id"] == RECIPE_UUID

    async def test_list_search(self, client):
        with (
            patch("routers.recipes.ensure_cache_fresh", new=AsyncMock()),
            patch("routers.recipes.get_cached_recipes", new=AsyncMock(return_value=[])),
        ):
            r = await client.get("/api/recipes?q=pasta&limit=10")
        assert r.status_code == 200
        assert r.json() == []

    async def test_cache_refresh(self, client):
        db = _FakeDB(count=15)
        with (
            patch("routers.recipes.task_manager"),
            patch("routers.recipes.get_db", new=AsyncMock(return_value=db)),
            patch("routers.recipes.refresh_recipe_cache", new=MagicMock()),
        ):
            r = await client.post("/api/cache/refresh")
        assert r.status_code == 200
        assert r.json()["count"] == 15

    async def test_recipe_link_redirect(self, client):
        # follow_redirects=False: let httpx stop at the 3xx so we can inspect it;
        # following it would chase the URL to a real Mealie host and fail.
        with _creds_ctx():
            r = await client.get("/api/recipe-link/pasta-bake", follow_redirects=False)
        assert r.status_code in (301, 302, 307)
        assert "pasta-bake" in r.headers["location"]

    async def test_recipe_link_invalid_slug(self, client):
        with _creds_ctx():
            r = await client.get("/api/recipe-link/bad slug!!")
        assert r.status_code == 400

    async def test_media_invalid_uuid(self, client):
        with _creds_ctx():
            r = await client.get("/api/media/not-a-uuid")
        assert r.status_code == 400

    async def test_get_recipe_exposes_ingredients_and_steps(self, client):
        full = {
            "id": RECIPE_UUID,
            "slug": "pasta-bake",
            "name": "Pasta Bake",
            "description": "Tasty",
            "recipeYield": "4 servings",
            "recipeIngredient": [
                {"display": "200g pasta", "title": "Base"},
                {"note": "2 eggs"},
                {"food": {"name": "salt"}},
                {"display": ""},
            ],
            "recipeInstructions": [
                {"text": "Boil water", "title": "Prep"},
                {"text": "   "},
                {"text": "Bake 20 min"},
            ],
        }
        with _creds_ctx(), patch(
            "routers.recipes.mealie_get", new=AsyncMock(return_value=full)
        ):
            r = await client.get("/api/recipes/pasta-bake")
        assert r.status_code == 200
        data = r.json()
        assert data["yield"] == "4 servings"
        assert [i["text"] for i in data["ingredients"]] == ["200g pasta", "2 eggs", "salt"]
        assert data["ingredients"][0]["title"] == "Base"
        assert [s["text"] for s in data["steps"]] == ["Boil water", "Bake 20 min"]
        assert data["steps"][0]["title"] == "Prep"

    @pytest.mark.parametrize("raw", ["servings", "  ", "personen", None])
    async def test_get_recipe_drops_yield_without_quantity(self, client, raw):
        full = {"id": RECIPE_UUID, "slug": "pasta-bake", "name": "Pasta Bake", "recipeYield": raw}
        with _creds_ctx(), patch(
            "routers.recipes.mealie_get", new=AsyncMock(return_value=full)
        ):
            r = await client.get("/api/recipes/pasta-bake")
        assert r.json()["yield"] is None

    async def test_get_recipe_invalid_slug(self, client):
        with _creds_ctx():
            r = await client.get("/api/recipes/bad slug!!")
        assert r.status_code == 400

    async def test_sparkle_returns_recipe(self, client):
        cached = [{"id": RECIPE_UUID, "name": "Pasta", "slug": "pasta"}]
        with patch("routers.recipes.get_cached_recipes", new=AsyncMock(return_value=cached)):
            r = await client.get("/api/sparkle?date=2025-06-01&meal_type=dinner")
        assert r.status_code == 200
        assert r.json()["id"] == RECIPE_UUID

    async def test_sparkle_invalid_date(self, client):
        r = await client.get("/api/sparkle?date=not-a-date")
        assert r.status_code == 400

    async def test_sparkle_empty_cache(self, client):
        with patch("routers.recipes.get_cached_recipes", new=AsyncMock(return_value=[])):
            r = await client.get("/api/sparkle?date=2025-06-01")
        assert r.status_code == 404

    async def test_quick_create(self, client):
        mock_resp = MagicMock()
        mock_resp.status_code = 200
        mock_resp.raise_for_status = MagicMock()
        mock_resp.json = MagicMock(return_value="pasta-bake")  # Mealie returns a bare slug string on create
        mock_http = MagicMock()
        mock_http.post = AsyncMock(return_value=mock_resp)

        with (
            _creds_ctx(),
            patch("routers.recipes.get_http_client", new=AsyncMock(return_value=mock_http)),
            patch("routers.recipes.mealie_get", new=AsyncMock(return_value=SAMPLE_RECIPE)),  # router fetches full recipe by slug
            patch("routers.recipes.upsert_recipe_cache", new=AsyncMock()),
        ):
            r = await client.post("/api/recipes/quick-create", json={"name": "Pasta Bake"})
        assert r.status_code == 200
        data = r.json()
        assert data["slug"] == "pasta-bake"
        assert data["id"] == RECIPE_UUID

    async def test_quick_create_empty_name(self, client):
        r = await client.post("/api/recipes/quick-create", json={"name": "   "})
        assert r.status_code == 422

    async def test_quick_create_name_too_long(self, client):
        r = await client.post("/api/recipes/quick-create", json={"name": "x" * 201})
        assert r.status_code == 422

    async def test_import_url_invalid_scheme(self, client):
        with _creds_ctx():
            r = await client.post("/api/recipes/import-url", json={"url": "ftp://example.com/pasta"})
        assert r.status_code == 422

    async def test_import_url_no_host(self, client):
        with _creds_ctx():
            r = await client.post("/api/recipes/import-url", json={"url": "http://"})
        assert r.status_code == 422

    async def test_import_url_video_routes_to_ai(self, client):
        upstream, mock_http = _ai_upstream(_mealie_response(201, "pasta-bake"))
        with (
            _creds_ctx(),
            upstream,
            patch("routers.recipes.mealie_get", new=AsyncMock(return_value=SAMPLE_RECIPE)),
            patch("routers.recipes.upsert_recipe_cache", new=AsyncMock()),
        ):
            r = await client.post("/api/recipes/import-url", json={"url": "https://youtube.com/shorts/ayKW8Qskazg"})
        assert r.status_code == 200
        call = mock_http.post.call_args
        assert call.args[0].endswith("/api/recipes/create/ai")
        assert call.kwargs["data"] == {"url": "https://youtube.com/shorts/ayKW8Qskazg"}

    async def test_import_url_translates_mealie_error(self, client):
        rejected = _mealie_response(400, {"detail": {"message": "The AI provider is rate limiting requests. Please wait a moment and try again"}})
        rejected.raise_for_status = MagicMock(side_effect=HTTPStatusError("400", request=MagicMock(), response=rejected))
        upstream, _ = _ai_upstream(rejected)
        with _creds_ctx(), upstream:
            r = await client.post(
                "/api/recipes/import-url",
                json={"url": "https://youtube.com/shorts/ayKW8Qskazg"},
                headers={"Accept-Language": "nl"},
            )
        assert r.status_code == 422
        assert r.json()["detail"].startswith("De AI-provider")

    async def test_import_ai_url_and_organizers(self, client):
        upstream, mock_http = _ai_upstream(_mealie_response(201, "pasta-bake"))
        with (
            _creds_ctx(),
            upstream,
            patch("routers.recipes.mealie_get", new=AsyncMock(return_value=SAMPLE_RECIPE)),
            patch("routers.recipes.upsert_recipe_cache", new=AsyncMock()),
            patch("routers.recipes.mealie_post", new=AsyncMock()),
        ):
            r = await client.post(
                "/api/recipes/import-ai",
                data={"url": "https://example.com/pasta", "create_new_organizers": "true"},
            )
        assert r.status_code == 200
        form = mock_http.post.call_args.kwargs["data"]
        assert form["url"] == "https://example.com/pasta"
        assert form["createNewOrganizers"] == "true"

    async def test_import_ai_rejects_bad_url(self, client):
        with _creds_ctx():
            r = await client.post("/api/recipes/import-ai", data={"url": "ftp://example.com"})
        assert r.status_code == 422


def _mealie_response(status_code: int, json_value=None):
    resp = MagicMock()
    resp.status_code = status_code
    resp.content = b"{}"
    resp.text = ""
    resp.raise_for_status = MagicMock()
    resp.json = MagicMock(return_value=json_value)
    return resp


def _ai_upstream(*responses):
    """Patch the ad-hoc httpx.AsyncClient used by the AI import route."""
    mock_http = MagicMock()
    mock_http.post = AsyncMock(side_effect=list(responses))
    cm = MagicMock()
    cm.__aenter__ = AsyncMock(return_value=mock_http)
    cm.__aexit__ = AsyncMock(return_value=False)
    return patch("routers.recipes.httpx.AsyncClient", MagicMock(return_value=cm)), mock_http


class TestRating:
    USER_ID = "33333333-3333-3333-3333-333333333333"

    def _mealie_get(self):
        async def fake(path):
            if path == "/api/users/self":
                return {"id": self.USER_ID}
            if path == f"/api/users/self/ratings/{RECIPE_UUID}":
                return {"recipeId": RECIPE_UUID, "rating": 4, "isFavorite": False}
            return SAMPLE_RECIPE
        return AsyncMock(side_effect=fake)

    async def test_get_rating_reads_fresh_from_mealie(self, client):
        mealie_get = self._mealie_get()
        with _creds_ctx(), patch("routers.recipes.mealie_get", mealie_get):
            r1 = await client.get(f"/api/recipes/{RECIPE_UUID}/rating")
            r2 = await client.get(f"/api/recipes/{RECIPE_UUID}/rating")
        assert r1.json() == {"rating": 4}
        assert r2.json() == {"rating": 4}
        assert mealie_get.await_count == 2

    async def test_get_rating_unrated_returns_null(self, client):
        async def fake(path):
            raise HTTPException(status_code=404, detail="User has not rated this recipe")
        with _creds_ctx(), patch("routers.recipes.mealie_get", AsyncMock(side_effect=fake)):
            r = await client.get(f"/api/recipes/{RECIPE_UUID}/rating")
        assert r.status_code == 200
        assert r.json() == {"rating": None}

    async def test_get_rating_rejects_bad_id(self, client):
        r = await client.get("/api/recipes/not-a-uuid/rating")
        assert r.status_code == 400

    async def test_set_rating_posts_to_own_user(self, client):
        post = AsyncMock(return_value=None)
        with (
            _creds_ctx(),
            patch("routers.recipes.mealie_get", self._mealie_get()),
            patch("routers.recipes.mealie_post", post),
        ):
            r = await client.patch(f"/api/recipes/{RECIPE_UUID}/rating", json={"rating": 5})
        assert r.status_code == 200
        post.assert_awaited_once_with(
            f"/api/users/{self.USER_ID}/ratings/{RECIPE_UUID}", {"rating": 5}
        )

    async def test_zero_clears_rating(self, client):
        post = AsyncMock(return_value=None)
        with (
            _creds_ctx(),
            patch("routers.recipes.mealie_get", self._mealie_get()),
            patch("routers.recipes.mealie_post", post),
        ):
            r = await client.patch(f"/api/recipes/{RECIPE_UUID}/rating", json={"rating": 0})
        assert r.status_code == 200
        post.assert_awaited_once_with(
            f"/api/users/{self.USER_ID}/ratings/{RECIPE_UUID}", {"rating": 0}
        )

    @pytest.mark.parametrize("rating", [-1, 6, 2.5])
    async def test_set_rating_rejects_out_of_range(self, client, rating):
        r = await client.patch(f"/api/recipes/{RECIPE_UUID}/rating", json={"rating": rating})
        assert r.status_code == 422

    async def test_set_rating_rejects_bad_id(self, client):
        r = await client.patch("/api/recipes/not-a-uuid/rating", json={"rating": 3})
        assert r.status_code == 400

    async def test_set_rating_rate_limited(self, client):
        with (
            _creds_ctx(),
            patch("routers.recipes.mealie_get", self._mealie_get()),
            patch("routers.recipes.mealie_post", AsyncMock(return_value=None)),
        ):
            codes = [
                (await client.patch(f"/api/recipes/{RECIPE_UUID}/rating", json={"rating": 3})).status_code
                for _ in range(21)
            ]
        assert codes[-1] == 429


class TestAiImport:
    def _import_ctx(self):
        stack = ExitStack()
        stack.enter_context(_creds_ctx())
        stack.enter_context(patch("routers.recipes.mealie_get", new=AsyncMock(return_value=SAMPLE_RECIPE)))
        stack.enter_context(patch("routers.recipes.upsert_recipe_cache", new=AsyncMock()))
        stack.enter_context(patch("routers.recipes.mealie_post", new=AsyncMock(return_value=None)))
        return stack

    async def test_text_only_import(self, client):
        patcher, mock_http = _ai_upstream(_mealie_response(201, "pasta-bake"))
        with self._import_ctx(), patcher:
            r = await client.post("/api/recipes/import-ai", data={"text": "2 eggs\nmix well"})
        assert r.status_code == 200
        assert r.json()["slug"] == "pasta-bake"
        url, kwargs = mock_http.post.call_args[0][0], mock_http.post.call_args[1]
        assert url.endswith("/api/recipes/create/ai")
        assert kwargs["data"]["content"] == "2 eggs\nmix well"

    async def test_photo_falls_back_to_legacy_endpoint(self, client):
        patcher, mock_http = _ai_upstream(
            _mealie_response(404),
            _mealie_response(201, "pasta-bake"),
        )
        with self._import_ctx(), patcher:
            r = await client.post(
                "/api/recipes/import-ai",
                files={"files": ("card.jpg", b"\xff\xd8\xff-not-really-a-jpeg", "image/jpeg")},
            )
        assert r.status_code == 200
        assert mock_http.post.call_count == 2
        assert mock_http.post.call_args_list[1][0][0].endswith("/api/recipes/create/image")

    async def test_text_only_on_old_mealie_is_rejected(self, client):
        patcher, _ = _ai_upstream(_mealie_response(404))
        with self._import_ctx(), patcher:
            r = await client.post("/api/recipes/import-ai", data={"text": "2 eggs"})
        assert r.status_code == 422
        assert "3.24" in r.json()["detail"]

    async def test_requires_photo_or_text(self, client):
        with self._import_ctx():
            r = await client.post("/api/recipes/import-ai", data={"text": "   "})
        assert r.status_code == 400

    async def test_rejects_non_image_upload(self, client):
        with self._import_ctx():
            r = await client.post(
                "/api/recipes/import-ai",
                files={"files": ("recipe.pdf", b"%PDF-", "application/pdf")},
            )
        assert r.status_code == 400


class TestIdentifierValidation:
    @pytest.mark.parametrize("check, value", [
        (require_uuid, "0f8fad5b-d9cb-469f-a165-70867728950e\n"),
        (require_slug, "pasta\n"),
        (require_slug, "../etc"),
    ])
    def test_rejects_values_with_extra_characters(self, check, value):
        with pytest.raises(HTTPException):
            check(value)

    def test_accepts_plain_values(self):
        require_uuid("0f8fad5b-d9cb-469f-a165-70867728950e")
        require_slug("pasta-carbonara")


class TestSafeRedirectPath:
    @pytest.mark.parametrize("path", ["//evil.example/x", "/\\evil.example/x", "/\\/evil.example", "https://evil.example", "evil"])
    def test_rejects_paths_that_leave_the_site(self, path):
        assert safe_redirect_path(path) == "/"

    @pytest.mark.parametrize("path", ["/", "/settings", "/mealplan?week=2"])
    def test_keeps_local_paths(self, path):
        assert safe_redirect_path(path) == path

    async def test_auth_page_redirects_to_the_server_sanitized_path(self, client):
        r = await client.get("/auth", params={"from": "/settings"})
        assert 'const from = "/settings";' in r.text
        assert "params.get('from')" not in r.text


class TestAuth:
    async def test_verify_when_auth_not_configured(self, client):
        r = await client.post("/api/auth/verify", json={"pin": "123456"})
        assert r.status_code == 400

    async def test_verify_correct_pin(self, client):
        with (
            patch("routers.auth.REQUIRE_AUTH", True),
            patch("routers.auth.PIN_CODE", "123456"),
            patch("config.create_session_token", return_value="tok"),
        ):
            r = await client.post("/api/auth/verify", json={"pin": "123456"})
        assert r.status_code == 200
        assert r.json()["ok"] is True

    async def test_verify_wrong_pin(self, client):
        with (
            patch("routers.auth.REQUIRE_AUTH", True),
            patch("routers.auth.PIN_CODE", "123456"),
        ):
            r = await client.post("/api/auth/verify", json={"pin": "000000"})
        assert r.status_code == 401

    async def test_verify_rate_limit(self, client):
        with (
            patch("routers.auth.REQUIRE_AUTH", True),
            patch("routers.auth.PIN_CODE", "123456"),
        ):
            for _ in range(5):  # 5 failed attempts is the auth lockout threshold
                await client.post("/api/auth/verify", json={"pin": "000000"})
            r = await client.post("/api/auth/verify", json={"pin": "000000"})
        assert r.status_code == 429

    async def test_logout(self, client):
        r = await client.post("/api/auth/logout")
        assert r.status_code == 200
        assert r.json()["ok"] is True




class TestActions:
    async def test_list(self, client):
        payload = {"items": [{"id": ACTION_UUID, "title": "Send to TV", "actionType": "link"}]}
        with patch("routers.actions.mealie_get", new=AsyncMock(return_value=payload)):
            r = await client.get("/api/recipe-actions")
        assert r.status_code == 200
        data = r.json()
        assert len(data) == 1
        assert data[0]["id"] == ACTION_UUID
        assert data[0]["name"] == "Send to TV"

    async def test_trigger_link_action(self, client):
        action = {"id": ACTION_UUID, "actionType": "link", "url": "https://tv.local/{slug}"}
        recipe = {"id": RECIPE_UUID, "slug": "pasta-bake"}
        with patch("routers.actions.mealie_get", new=AsyncMock(side_effect=[action, recipe])):
            r = await client.post(
                f"/api/recipe-actions/{ACTION_UUID}/trigger",
                json={"recipe_slug": "pasta-bake"},
            )
        assert r.status_code == 200
        data = r.json()
        assert data["type"] == "link"
        assert "pasta-bake" in data["url"]

    async def test_trigger_invalid_action_uuid(self, client):
        r = await client.post(
            "/api/recipe-actions/not-a-uuid/trigger",
            json={"recipe_slug": "pasta-bake"},
        )
        assert r.status_code == 400

    async def test_trigger_invalid_slug(self, client):
        r = await client.post(
            f"/api/recipe-actions/{ACTION_UUID}/trigger",
            json={"recipe_slug": "bad slug!!"},
        )
        assert r.status_code == 422

    async def test_list_falls_back_when_first_path_is_empty(self, client):
        responses = [
            {"items": []},
            {"items": [{"id": ACTION_UUID, "title": "Send to TV", "actionType": "post"}]},
        ]
        with patch("routers.actions.mealie_get", new=AsyncMock(side_effect=responses)):
            r = await client.get("/api/recipe-actions")
        assert r.status_code == 200
        assert [a["id"] for a in r.json()] == [ACTION_UUID]

    async def test_list_survives_non_json_response(self, client):
        error = HTTPException(status_code=502, detail="Mealie returned an unexpected response.")
        with patch("routers.actions.mealie_get", new=AsyncMock(side_effect=error)):
            r = await client.get("/api/recipe-actions")
        assert r.status_code == 200
        assert r.json() == []

    async def test_trigger_post_action_with_empty_mealie_response(self, client):
        action = {"id": ACTION_UUID, "actionType": "post"}
        with (
            patch("routers.actions.mealie_get", new=AsyncMock(return_value=action)),
            patch("routers.actions.mealie_post", new=AsyncMock(return_value=None)),
        ):
            r = await client.post(
                f"/api/recipe-actions/{ACTION_UUID}/trigger",
                json={"recipe_slug": "pasta-bake"},
            )
        assert r.status_code == 200
        assert r.json() == {"type": "post", "ok": True}


class TestMealieResponseHandling:
    async def _post(self, status_code, content, json_value=None):
        import mealie as mealie_mod

        resp = MagicMock()
        resp.status_code = status_code
        resp.content = content
        resp.raise_for_status = MagicMock()
        resp.json = (
            MagicMock(return_value=json_value)
            if json_value is not None
            else MagicMock(side_effect=ValueError("not json"))
        )
        mock_client = MagicMock()
        mock_client.post = AsyncMock(return_value=resp)

        with (
            patch("mealie.get_credentials", return_value=(MEALIE_URL, API_TOKEN)),
            patch("mealie.get_http_client", new=AsyncMock(return_value=mock_client)),
        ):
            return await mealie_mod.mealie_post("/api/test", {})

    async def test_empty_body_returns_none(self):
        assert await self._post(202, b"") is None

    async def test_non_json_body_raises_502(self):
        with pytest.raises(HTTPException) as exc:
            await self._post(200, b"<!doctype html><html></html>")
        assert exc.value.status_code == 502

class TestBodySizeLimit:
    async def test_oversized_body_rejected(self, client):
        big = b'{"name":"' + b"x" * (65 * 1024) + b'"}'  # 65 KB intentionally exceeds the 64 KB limit
        r = await client.post(
            "/api/recipes/quick-create",
            content=big,
            # Content-Length must be set explicitly; httpx won't add it for raw content by default
            headers={"Content-Type": "application/json", "Content-Length": str(len(big))},
        )
        assert r.status_code == 413


class TestOutboundSemaphore:
    async def test_semaphore_limits_concurrent_mealie_calls(self):
        """10 concurrent Mealie calls must never exceed the semaphore cap of 4."""
        import asyncio
        import mealie as mealie_mod

        SEM_CAP = 4  # must match _outbound_sem initial value in mealie.py
        peak_concurrent = 0
        active = 0

        async def _counting_get(url, headers):
            nonlocal peak_concurrent, active
            active += 1
            peak_concurrent = max(peak_concurrent, active)
            await asyncio.sleep(0)  # yield so other coroutines can be scheduled
            active -= 1
            resp = MagicMock()
            resp.status_code = 200
            resp.raise_for_status = MagicMock()
            resp.json = MagicMock(return_value={"items": []})
            return resp

        mock_client = MagicMock()
        mock_client.get = _counting_get

        with (
            patch("mealie.get_credentials", return_value=(MEALIE_URL, API_TOKEN)),
            patch("mealie.get_http_client", new=AsyncMock(return_value=mock_client)),
        ):
            await asyncio.gather(*[
                mealie_mod.mealie_get("/api/test") for _ in range(10)
            ])

        assert peak_concurrent <= SEM_CAP


class TestScriptNonce:
    @pytest.mark.parametrize("path", ["/", "/auth"])
    async def test_inline_scripts_run_by_nonce_only(self, client, path):
        r = await client.get(path)
        script_src = next(d for d in r.headers["content-security-policy"].split(";") if d.strip().startswith("script-src"))
        nonce = re.search(r"'nonce-([^']+)'", script_src).group(1)
        assert "'unsafe-inline'" not in script_src
        inline = [tag for tag in re.findall(r"<script[^>]*>", r.text) if "src=" not in tag]
        assert inline
        assert all(f'nonce="{nonce}"' in tag for tag in inline)

    async def test_nonce_changes_per_response(self, client):
        first = (await client.get("/auth")).headers["content-security-policy"]
        second = (await client.get("/auth")).headers["content-security-policy"]
        assert first != second
