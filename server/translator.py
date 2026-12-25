"""Async multi-engine translator with batch translation for real-time & pre-cached YouTube subtitles."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import urllib.request
from collections import OrderedDict, deque
from dataclasses import dataclass
from typing import Deque, List, Optional, Sequence, Tuple

import httpx

logger = logging.getLogger("ylst.translator")

LANG_LABELS = {
    "ja": "日语",
    "en": "英语",
    "auto": "外语",
}


def resolve_system_proxy(explicit_proxy: str = "") -> str:
    """Resolve explicit proxy -> environment proxy -> Windows system proxy."""
    if explicit_proxy and explicit_proxy.strip():
        return explicit_proxy.strip()
    for env_key in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"):
        val = os.environ.get(env_key, "").strip()
        if val:
            return val
    try:
        proxies = urllib.request.getproxies()
        for k in ("https", "http", "all"):
            val = (proxies.get(k) or "").strip()
            if val:
                if "://" not in val:
                    val = f"http://{val}"
                return val
    except Exception:
        pass
    return ""


@dataclass
class TranslatorConfig:
    engine: str = "google_free"  # google_free | openai_compatible | none
    target_lang: str = "zh-CN"
    api_base_url: str = "https://api.openai.com/v1"
    api_key: str = ""
    model: str = "gpt-4o-mini"
    proxy: str = ""
    fast_partial_with_google: bool = True
    system_prompt: str = (
        "你是专业影视字幕实时同传译员。将输入的日语或英语口语实时翻译为自然、简洁、通顺的简体中文字幕。"
        "规则：1) 只输出最终中文译文，禁止解释、注释、引号或前缀；"
        "2) 结合上下文保持人名、专有名词和语气一致；"
        "3) 适配电影字幕阅读节奏，口语化表达。"
    )

    @classmethod
    def from_dict(cls, data: Optional[dict]) -> "TranslatorConfig":
        if not isinstance(data, dict):
            return cls()
        defaults = cls()
        return cls(
            engine=str(data.get("engine") or defaults.engine),
            target_lang=str(data.get("targetLang") or data.get("target_lang") or defaults.target_lang),
            api_base_url=str(data.get("apiBaseUrl") or data.get("api_base_url") or defaults.api_base_url).strip(),
            api_key=str(data.get("apiKey") or data.get("api_key") or "").strip(),
            model=str(data.get("model") or defaults.model).strip(),
            proxy=str(data.get("proxy") or "").strip(),
            fast_partial_with_google=bool(
                data.get("fastPartialWithGoogle", data.get("fast_partial_with_google", True))
            ),
            system_prompt=str(data.get("systemPrompt") or data.get("system_prompt") or defaults.system_prompt),
        )


@dataclass
class TranslationResult:
    text: str
    engine_used: str
    warning: Optional[str] = None


class TranslationService:
    """Thread-safe async translator with LRU cache, batch mode, context window, and automatic fallback."""

    def __init__(self, max_cache_size: int = 4096) -> None:
        self._cache: OrderedDict[Tuple[str, str, str, str, str], str] = OrderedDict()
        self._max_cache_size = max_cache_size
        self._clients: dict[str, httpx.AsyncClient] = {}
        self._client_lock = asyncio.Lock()

    async def _get_client(self, proxy: str) -> httpx.AsyncClient:
        effective_proxy = resolve_system_proxy(proxy)
        key = effective_proxy or "__direct__"
        async with self._client_lock:
            client = self._clients.get(key)
            if client is None or client.is_closed:
                kwargs: dict = {
                    "timeout": httpx.Timeout(10.0, connect=4.5),
                    "follow_redirects": True,
                    "headers": {
                        "User-Agent": (
                            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                            "AppleWebKit/537.36 (KHTML, like Gecko) "
                            "Chrome/131.0.0.0 Safari/537.36"
                        )
                    },
                }
                if effective_proxy:
                    kwargs["proxy"] = effective_proxy
                    kwargs["trust_env"] = False
                else:
                    kwargs["trust_env"] = True
                client = httpx.AsyncClient(**kwargs)
                self._clients[key] = client
            return client

    async def close(self) -> None:
        async with self._client_lock:
            for client in self._clients.values():
                if not client.is_closed:
                    await client.aclose()
            self._clients.clear()

    def _cache_get(self, key: Tuple[str, str, str, str, str]) -> Optional[str]:
        val = self._cache.get(key)
        if val is not None:
            self._cache.move_to_end(key)
        return val

    def _cache_put(self, key: Tuple[str, str, str, str, str], val: str) -> None:
        self._cache[key] = val
        self._cache.move_to_end(key)
        while len(self._cache) > self._max_cache_size:
            self._cache.popitem(last=False)

    async def translate(
        self,
        text: str,
        source_lang: str,
        config: TranslatorConfig,
        context_pairs: Optional[Deque[Tuple[str, str]]] = None,
        is_partial: bool = False,
    ) -> TranslationResult:
        cleaned = text.strip()
        if not cleaned or config.engine == "none":
            return TranslationResult(text="", engine_used="none")

        effective_engine = config.engine
        if is_partial and config.engine == "openai_compatible" and config.fast_partial_with_google:
            effective_engine = "google_free"

        cache_model = config.model if effective_engine == "openai_compatible" else ""
        cache_key = (effective_engine, cache_model, source_lang or "auto", config.target_lang, cleaned)
        cached = self._cache_get(cache_key)
        if cached is not None:
            return TranslationResult(text=cached, engine_used=effective_engine)

        if effective_engine == "openai_compatible":
            try:
                translated = await self._translate_openai(
                    cleaned,
                    source_lang=source_lang,
                    config=config,
                    context_pairs=context_pairs,
                    is_partial=is_partial,
                )
                if translated:
                    self._cache_put(cache_key, translated)
                    return TranslationResult(text=translated, engine_used="openai_compatible")
            except Exception as exc:
                logger.warning("OpenAI-compatible translation failed (%s), falling back to google_free", exc)
                fallback = await self._translate_google_safe(cleaned, source_lang, config)
                return TranslationResult(
                    text=fallback,
                    engine_used="google_free",
                    warning=f"LLM翻译失败已自动降级: {exc}",
                )

        try:
            translated = await self._translate_google(cleaned, source_lang, config)
            if translated:
                self._cache_put(cache_key, translated)
            return TranslationResult(text=translated, engine_used="google_free")
        except Exception as exc:
            logger.warning("Google free translation failed: %s", exc)
            return TranslationResult(
                text="",
                engine_used="google_free",
                warning=f"翻译请求失败: {exc}",
            )

    async def translate_batch(
        self,
        texts: Sequence[str],
        source_lang: str,
        config: TranslatorConfig,
        context_pairs: Optional[Sequence[Tuple[str, str]]] = None,
    ) -> Tuple[List[str], Optional[str]]:
        """Translate a chunk of subtitle segments in one batch for high throughput & context quality."""
        if not texts:
            return [], None
        if config.engine == "none":
            return [""] * len(texts), None

        cleaned = [t.strip() for t in texts]
        results: List[Optional[str]] = [None] * len(cleaned)
        missing_indices: List[int] = []

        cache_model = config.model if config.engine == "openai_compatible" else ""
        for idx, txt in enumerate(cleaned):
            if not txt:
                results[idx] = ""
                continue
            key = (config.engine, cache_model, source_lang or "auto", config.target_lang, txt)
            hit = self._cache_get(key)
            if hit is not None:
                results[idx] = hit
            else:
                missing_indices.append(idx)

        if not missing_indices:
            return [r or "" for r in results], None

        missing_texts = [cleaned[i] for i in missing_indices]
        warning: Optional[str] = None

        # Batch translate missing entries
        if config.engine == "openai_compatible":
            try:
                batch_out = await self._translate_openai_batch(
                    missing_texts,
                    source_lang=source_lang,
                    config=config,
                    context_pairs=context_pairs,
                )
                for idx, zh in zip(missing_indices, batch_out):
                    results[idx] = zh
                    if zh:
                        key = (config.engine, cache_model, source_lang or "auto", config.target_lang, cleaned[idx])
                        self._cache_put(key, zh)
                return [r or "" for r in results], None
            except Exception as exc:
                logger.warning("LLM batch translate failed (%s), falling back to google_free batch", exc)
                warning = f"LLM批量翻译失败已自动降级: {exc}"

        # Google Free batched translation (1 HTTP call per <= 14 lines / <= 2800 chars)
        translated_missing = await self._translate_google_batch(missing_texts, source_lang, config)
        for idx, zh in zip(missing_indices, translated_missing):
            results[idx] = zh
            if zh:
                key = ("google_free", "", source_lang or "auto", config.target_lang, cleaned[idx])
                self._cache_put(key, zh)

        return [r or "" for r in results], warning

    async def _translate_google_batch(
        self,
        texts: Sequence[str],
        source_lang: str,
        config: TranslatorConfig,
    ) -> List[str]:
        out: List[str] = [""] * len(texts)
        # Partition into groups keeping query length safe for GET URL
        groups: List[List[int]] = []
        cur: List[int] = []
        cur_chars = 0
        for i, t in enumerate(texts):
            t_len = len(t) + 2
            if cur and (len(cur) >= 12 or cur_chars + t_len > 1500):
                groups.append(cur)
                cur = []
                cur_chars = 0
            cur.append(i)
            cur_chars += t_len
        if cur:
            groups.append(cur)

        sem = asyncio.Semaphore(4)

        async def run_group(indices: List[int]) -> None:
            if len(indices) == 1:
                i = indices[0]
                async with sem:
                    out[i] = await self._translate_google_safe(texts[i], source_lang, config)
                return

            joined = "\n".join(texts[i].replace("\n", " ") for i in indices)
            async with sem:
                try:
                    translated_blob = await self._translate_google(joined, source_lang, config)
                    lines = [ln.strip() for ln in translated_blob.split("\n") if ln.strip() != ""]
                    if len(lines) == len(indices):
                        for i, zh in zip(indices, lines):
                            out[i] = zh
                        return
                except Exception:
                    pass

            # Fallback: translate lines concurrently if newline alignment drifted
            async def one(i: int) -> None:
                async with sem:
                    out[i] = await self._translate_google_safe(texts[i], source_lang, config)

            await asyncio.gather(*(one(i) for i in indices))

        await asyncio.gather(*(run_group(g) for g in groups))
        return out

    async def _translate_openai_batch(
        self,
        texts: Sequence[str],
        source_lang: str,
        config: TranslatorConfig,
        context_pairs: Optional[Sequence[Tuple[str, str]]] = None,
    ) -> List[str]:
        base_url = (config.api_base_url or "https://api.openai.com/v1").rstrip("/")
        api_key = config.api_key or os.environ.get("YLST_LLM_API_KEY", "") or os.environ.get("OPENAI_API_KEY", "")
        is_local = any(h in base_url for h in ("127.0.0.1", "localhost", "0.0.0.0"))
        if not api_key and not is_local:
            raise ValueError("未配置 API Key")

        endpoint = base_url if base_url.endswith("/chat/completions") else f"{base_url}/chat/completions"
        lang_name = LANG_LABELS.get(source_lang, "外语")

        ctx_block = ""
        if context_pairs:
            ctx_lines = [f"{s} => {z}" for s, z in list(context_pairs)[-3:]]
            ctx_block = "前文参考：\n" + "\n".join(ctx_lines) + "\n\n"

        numbered = "\n".join(f"[{i}] {t}" for i, t in enumerate(texts))
        user_prompt = (
            f"{ctx_block}请将以下 {len(texts)} 条{lang_name}字幕逐条翻译为自然口语化的简体中文。"
            "严格保持相同的编号格式 `[编号] 译文`，每条一行，禁止合并或遗漏，禁止输出多余解释：\n"
            f"{numbered}"
        )

        headers = {"Content-Type": "application/json"}
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"

        body = {
            "model": config.model or "gpt-4o-mini",
            "messages": [
                {"role": "system", "content": config.system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "temperature": 0.2,
            "max_tokens": max(320, len(texts) * 90),
        }

        client = await self._get_client(config.proxy)
        resp = await client.post(endpoint, headers=headers, json=body, timeout=18.0)
        resp.raise_for_status()
        data = resp.json()
        content = ((data.get("choices") or [{}])[0].get("message") or {}).get("content") or ""

        parsed = {}
        for line in content.splitlines():
            m = re.match(r"^\s*\[(\d+)\]\s*(.+?)\s*$", line)
            if m:
                parsed[int(m.group(1))] = m.group(2).strip()

        if len(parsed) == len(texts):
            return [parsed[i] for i in range(len(texts))]

        # Second chance: plain line count match
        raw_lines = [re.sub(r"^\s*\[?\d+\]?[\.\):：]?\s*", "", ln).strip() for ln in content.splitlines() if ln.strip()]
        if len(raw_lines) == len(texts):
            return raw_lines

        raise ValueError(f"LLM 批量返回行数不匹配 ({len(parsed)}/{len(texts)})")

    async def _translate_google_safe(
        self, text: str, source_lang: str, config: TranslatorConfig
    ) -> str:
        try:
            return await self._translate_google(text, source_lang, config)
        except Exception as exc:
            logger.warning("Fallback google_free also failed: %s", exc)
            return ""

    async def _translate_google(
        self, text: str, source_lang: str, config: TranslatorConfig
    ) -> str:
        sl = source_lang if source_lang in ("ja", "en") else "auto"
        tl = config.target_lang or "zh-CN"
        client = await self._get_client(config.proxy)
        params = {
            "client": "gtx",
            "sl": sl,
            "tl": tl,
            "dt": "t",
            "q": text,
        }
        last_err: Optional[Exception] = None
        for attempt in range(2):
            try:
                resp = await client.get(
                    "https://translate.googleapis.com/translate_a/single",
                    params=params,
                    timeout=5.5,
                )
                resp.raise_for_status()
                payload = resp.json()
                if not payload or not isinstance(payload[0], list):
                    return ""
                parts = [seg[0] for seg in payload[0] if isinstance(seg, list) and seg and seg[0]]
                return "".join(parts).strip()
            except Exception as exc:
                last_err = exc
                if attempt == 0:
                    await asyncio.sleep(0.15)
        raise RuntimeError(str(last_err))

    async def _translate_openai(
        self,
        text: str,
        source_lang: str,
        config: TranslatorConfig,
        context_pairs: Optional[Deque[Tuple[str, str]]] = None,
        is_partial: bool = False,
    ) -> str:
        base_url = (config.api_base_url or "https://api.openai.com/v1").rstrip("/")
        api_key = config.api_key or os.environ.get("YLST_LLM_API_KEY", "") or os.environ.get("OPENAI_API_KEY", "")
        is_local = any(h in base_url for h in ("127.0.0.1", "localhost", "0.0.0.0"))
        if not api_key and not is_local:
            raise ValueError("未配置 API Key")

        endpoint = base_url if base_url.endswith("/chat/completions") else f"{base_url}/chat/completions"
        lang_name = LANG_LABELS.get(source_lang, "外语")

        messages = [{"role": "system", "content": config.system_prompt}]
        if context_pairs and not is_partial:
            ctx_lines = [f"原句: {src}\n译文: {zh}" for src, zh in list(context_pairs)[-3:]]
            if ctx_lines:
                messages.append(
                    {
                        "role": "user",
                        "content": (
                            "以下是前文对话参考（仅用于保持译名和上下文连贯，不要重复翻译前文）：\n"
                            + "\n---\n".join(ctx_lines)
                            + f"\n\n请翻译下面这句{lang_name}为简体中文：\n{text}"
                        ),
                    }
                )
            else:
                messages.append({"role": "user", "content": f"请翻译下面这句{lang_name}为简体中文：\n{text}"})
        else:
            messages.append({"role": "user", "content": f"请翻译下面这句{lang_name}为简体中文：\n{text}"})

        headers = {"Content-Type": "application/json"}
        if api_key:
            headers["Authorization"] = f"Bearer {api_key}"

        body = {
            "model": config.model or "gpt-4o-mini",
            "messages": messages,
            "temperature": 0.2,
            "max_tokens": 180 if is_partial else 320,
        }

        client = await self._get_client(config.proxy)
        resp = await client.post(
            endpoint,
            headers=headers,
            json=body,
            timeout=3.8 if is_partial else 10.0,
        )
        resp.raise_for_status()
        data = resp.json()
        choices = data.get("choices") or []
        if not choices:
            return ""
        content = (choices[0].get("message") or {}).get("content") or ""
        return content.strip().strip('"').strip("'")
