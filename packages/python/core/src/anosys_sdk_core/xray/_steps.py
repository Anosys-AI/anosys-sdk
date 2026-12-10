"""``step`` and ``decision``: what an app adds to its own code."""

import asyncio
import functools
import inspect
import threading
from typing import Any, Callable, List, Optional, Tuple

from anosys_sdk_core.xray import _runtime
from anosys_sdk_core.xray._names import clean_id, outcome_label, reported_failure, step_attributes


def _who() -> Any:
    """The task or thread running now, so one step object can be shared by several."""
    try:
        task = asyncio.current_task()
    except RuntimeError:
        task = None
    return task or threading.get_ident()


class _Inside:
    """The span is in context only within this block."""

    __slots__ = ("_scope",)

    def __init__(self, scope: Optional[_runtime.Scope]):
        self._scope = scope

    def __enter__(self) -> None:
        if self._scope is not None:
            self._scope.enter()

    def __exit__(self, *_error: Any) -> None:
        if self._scope is not None:
            self._scope.leave()


class Step:
    """A decorator and a context manager (``with`` and ``async with``)."""

    def __init__(self, node_id: Any, type: Any = None, edge: Any = None, workflow: Any = None):
        self._id = clean_id(node_id)
        self._attributes = step_attributes(self._id, type, edge, workflow)
        self._open: List[Tuple[Any, Optional[_runtime.Scope]]] = []

    def _scope(self) -> Optional[_runtime.Scope]:
        return _runtime.open_scope(self._id, self._attributes)

    # ── with ─────────────────────────────────────────────────────────────────

    def __enter__(self) -> None:
        scope = self._scope()
        if scope is not None:
            scope.enter()
        self._open.append((_who(), scope))

    def __exit__(self, kind: Any, error: Any, trace: Any) -> bool:
        who, entries = _who(), list(self._open)
        entry = next((e for e in reversed(entries) if e[0] == who), entries[-1] if entries else (None, None))
        try:
            self._open.remove(entry)
        except ValueError:
            pass
        scope = entry[1]
        if scope is not None:
            scope.leave()
            scope.end(error)
        return False

    async def __aenter__(self) -> None:
        self.__enter__()

    async def __aexit__(self, kind: Any, error: Any, trace: Any) -> bool:
        return self.__exit__(kind, error, trace)

    # ── @ ────────────────────────────────────────────────────────────────────

    def __call__(self, fn: Any) -> Any:
        if isinstance(fn, (staticmethod, classmethod)):
            return type(fn)(self(fn.__func__))
        if not inspect.isfunction(fn):
            # a task, cached or partial object: a wrapper would hide its own methods from the app
            _runtime.tell(f"AnoSys xRay: {self._id} is not traced; put the step directly above the function")
            return fn
        if inspect.isasyncgenfunction(fn):
            return self._async_generator(fn)
        if inspect.isgeneratorfunction(fn):
            return self._generator(fn)
        if inspect.iscoroutinefunction(fn):
            return self._coroutine(fn)
        return self._function(fn)

    def _function(self, fn: Callable) -> Callable:
        @functools.wraps(fn)
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            scope = self._scope()
            if scope is None:
                return fn(*args, **kwargs)
            scope.enter()
            try:
                result = fn(*args, **kwargs)
            except BaseException as error:
                scope.leave()
                scope.end(error)
                raise
            scope.leave()
            _end_with(scope, result)
            return result

        return wrapper

    def _coroutine(self, fn: Callable) -> Callable:
        @functools.wraps(fn)
        async def wrapper(*args: Any, **kwargs: Any) -> Any:
            scope = self._scope()
            if scope is None:
                return await fn(*args, **kwargs)
            scope.enter()
            try:
                result = await fn(*args, **kwargs)
            except BaseException as error:
                scope.leave()
                scope.end(error)
                raise
            scope.leave()
            _end_with(scope, result)
            return result

        return wrapper

    def _generator(self, fn: Callable) -> Callable:
        @functools.wraps(fn)
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            generator = fn(*args, **kwargs)
            scope = self._scope()
            if scope is None:
                return (yield from generator)
            advance, value = generator.send, None
            try:  # "yield from", with the span in context only while the generator runs
                while True:
                    try:
                        with _Inside(scope):
                            item = advance(value)
                    except StopIteration as stop:
                        scope.end()
                        return stop.value
                    try:
                        value = yield item
                        advance = generator.send
                    except GeneratorExit:
                        with _Inside(scope):
                            generator.close()
                        raise
                    except BaseException as error:
                        advance, value = generator.throw, error
            except BaseException as error:
                scope.end(error)
                raise

        return wrapper

    def _async_generator(self, fn: Callable) -> Callable:
        @functools.wraps(fn)
        async def wrapper(*args: Any, **kwargs: Any) -> Any:
            generator = fn(*args, **kwargs)
            scope = self._scope()
            advance, value = generator.asend, None
            try:
                while True:
                    try:
                        with _Inside(scope):
                            item = await advance(value)
                    except StopAsyncIteration:
                        break
                    try:
                        value = yield item
                        advance = generator.asend
                    except GeneratorExit:
                        with _Inside(scope):
                            await generator.aclose()
                        raise
                    except BaseException as error:
                        advance, value = generator.athrow, error
            except BaseException as error:
                if scope is not None:
                    scope.end(error)
                raise
            if scope is not None:
                scope.end()

        return wrapper


def _end_with(scope: Any, result: Any) -> None:
    """Ends a step that returned: as failed when its result says so (see reported_failure)."""
    failure = reported_failure(result)
    if failure:
        scope.end(None, True, **failure)
    else:
        scope.end()


def step(node_id: Any, type: Any = None, edge: Any = None, workflow: Any = None, **_unknown: Any) -> Any:
    """
    One step of the app, as a decorator or a ``with`` block.

    ``node_id`` starts with its layer (ui, api, fn, agent, data or ext): ``agent.support.planner``.
    """
    if inspect.isroutine(node_id):  # used as a bare @xray.step
        module = str(getattr(node_id, "__module__", "") or "app").rsplit(".", 1)[-1]
        return Step(f"fn.{module}.{getattr(node_id, '__name__', 'step')}")(node_id)
    return Step(node_id, type, edge, workflow)


def decision(node_id: Any, outcome: Any) -> None:
    """Which way the code went: a short label such as ``"approved"``, never data."""
    try:
        name = clean_id(node_id)
        attributes = step_attributes(name, "decision", "conditional")
        attributes["anosys.condition"] = outcome_label(outcome)
        scope = _runtime.open_scope(name, attributes)
        if scope is not None:
            scope.end()
    except Exception:
        pass
