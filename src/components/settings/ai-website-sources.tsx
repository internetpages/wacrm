'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  Globe,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  List,
  EyeOff,
  Eye,
  ExternalLink,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Badge } from '@/components/ui/badge';
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  CardDescription,
} from '@/components/ui/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useTranslations } from 'next-intl';

type Schedule = 'manual' | 'daily' | 'weekly';
type RunStatus = 'running' | 'succeeded' | 'partial' | 'failed';

interface SyncCounts {
  found: number;
  added: number;
  updated: number;
  unchanged: number;
  removed: number;
  failed: number;
  noContent: number;
}

interface WebsiteSource {
  id: string;
  start_url: string;
  sitemap_url: string | null;
  include_patterns: string[];
  exclude_patterns: string[];
  max_pages: number;
  schedule: Schedule;
  excluded_urls: string[];
  last_sync_at: string | null;
  last_status: RunStatus | null;
  last_summary: {
    counts?: SyncCounts;
    errors?: { url: string; error: string }[];
    capped?: boolean;
    fatal?: string | null;
  } | null;
}

interface SyncedPage {
  id: string;
  title: string;
  source_url: string;
  last_synced_at: string | null;
  sync_status: 'active' | 'removed' | 'excluded' | 'no_content' | 'failed' | null;
  sync_error: string | null;
}

interface FormState {
  start_url: string;
  sitemap_url: string;
  include_patterns: string;
  exclude_patterns: string;
  max_pages: string;
  schedule: Schedule;
}

const POLL_MS = 5000;

function fmt(ts: string | null): string {
  return ts ? new Date(ts).toLocaleString() : '—';
}

function statusVariant(status: string | null): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'succeeded' || status === 'active') return 'default';
  if (status === 'failed' || status === 'removed') return 'destructive';
  if (status === 'running') return 'secondary';
  return 'outline';
}

/**
 * "Website sources" — sync pages of the business's own website into the
 * knowledge base. Synced pages are read-only here; the sync keeps them
 * current, and a page can be excluded from future syncs.
 */
export function AiWebsiteSourcesCard({
  accountId,
  canEdit,
}: {
  accountId: string | null;
  canEdit: boolean;
}) {
  const t = useTranslations('Settings.aiWebsite');
  const [sources, setSources] = useState<WebsiteSource[]>([]);
  const [defaultExcludes, setDefaultExcludes] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<'new' | string | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState<string | null>(null);
  const [pagesFor, setPagesFor] = useState<string | null>(null);
  const [pages, setPages] = useState<SyncedPage[]>([]);
  const [pagesLoading, setPagesLoading] = useState(false);
  const loadedAccountIdRef = useRef<string | null>(null);

  const fetchSources = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true);
      try {
        const res = await fetch('/api/ai/website-sources');
        const data = await res.json();
        if (res.ok) {
          setSources(data.sources ?? []);
          setDefaultExcludes(data.default_exclude_patterns ?? []);
        } else if (!quiet) {
          toast.error(data.error ?? t('loadFailed'));
        }
      } catch {
        if (!quiet) toast.error(t('loadFailed'));
      } finally {
        if (!quiet) setLoading(false);
      }
    },
    [t],
  );

  const fetchPages = useCallback(
    async (sourceId: string, quiet = false) => {
      if (!quiet) setPagesLoading(true);
      try {
        const res = await fetch(`/api/ai/website-sources/${sourceId}/pages`);
        const data = await res.json();
        if (res.ok) setPages(data.pages ?? []);
        else if (!quiet) toast.error(data.error ?? t('loadFailed'));
      } catch {
        if (!quiet) toast.error(t('loadFailed'));
      } finally {
        if (!quiet) setPagesLoading(false);
      }
    },
    [t],
  );

  useEffect(() => {
    if (!accountId || loadedAccountIdRef.current === accountId) return;
    loadedAccountIdRef.current = accountId;
    void fetchSources();
  }, [accountId, fetchSources]);

  // Poll while a sync runs so the counts and status stay live.
  const anyRunning = sources.some((s) => s.last_status === 'running');
  useEffect(() => {
    if (!anyRunning) return;
    const timer = setInterval(() => {
      void fetchSources(true);
      if (pagesFor) void fetchPages(pagesFor, true);
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [anyRunning, fetchSources, fetchPages, pagesFor]);

  const openNew = () => {
    setEditing('new');
    setForm({
      start_url: '',
      sitemap_url: '',
      include_patterns: '',
      exclude_patterns: defaultExcludes.join('\n'),
      max_pages: '200',
      schedule: 'manual',
    });
  };

  const openEdit = (s: WebsiteSource) => {
    setEditing(s.id);
    setForm({
      start_url: s.start_url,
      sitemap_url: s.sitemap_url ?? '',
      include_patterns: s.include_patterns.join('\n'),
      exclude_patterns: s.exclude_patterns.join('\n'),
      max_pages: String(s.max_pages),
      schedule: s.schedule,
    });
  };

  const closeForm = () => {
    setEditing(null);
    setForm(null);
  };

  const save = async () => {
    if (!form) return;
    if (!form.start_url.trim()) {
      toast.error(t('startUrlRequired'));
      return;
    }
    setSaving(true);
    try {
      const isNew = editing === 'new';
      const lines = (v: string) => v.split('\n').map((x) => x.trim()).filter(Boolean);
      const res = await fetch(
        isNew ? '/api/ai/website-sources' : `/api/ai/website-sources/${editing}`,
        {
          method: isNew ? 'POST' : 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            start_url: form.start_url.trim(),
            sitemap_url: form.sitemap_url.trim(),
            include_patterns: lines(form.include_patterns),
            exclude_patterns: lines(form.exclude_patterns),
            max_pages: Number(form.max_pages),
            schedule: form.schedule,
          }),
        },
      );
      const data = await res.json();
      if (res.ok) {
        toast.success(t('saved'));
        closeForm();
        await fetchSources(true);
      } else {
        toast.error(data.error ?? t('saveFailed'));
      }
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (s: WebsiteSource) => {
    if (!window.confirm(t('deleteConfirm', { url: s.start_url }))) return;
    try {
      const res = await fetch(`/api/ai/website-sources/${s.id}`, { method: 'DELETE' });
      if (res.ok) {
        toast.success(t('deleted'));
        setSources((list) => list.filter((x) => x.id !== s.id));
        if (pagesFor === s.id) setPagesFor(null);
      } else {
        const data = await res.json();
        toast.error(data.error ?? t('deleteFailed'));
      }
    } catch {
      toast.error(t('deleteFailed'));
    }
  };

  const syncNow = async (s: WebsiteSource) => {
    setSyncing(s.id);
    try {
      const res = await fetch(`/api/ai/website-sources/${s.id}/sync`, { method: 'POST' });
      const data = await res.json();
      if (res.ok) toast.success(t('syncStarted'));
      else toast.error(data.error ?? t('syncFailed'));
      await fetchSources(true);
    } catch {
      toast.error(t('syncFailed'));
    } finally {
      setSyncing(null);
    }
  };

  const togglePages = (s: WebsiteSource) => {
    if (pagesFor === s.id) {
      setPagesFor(null);
      return;
    }
    setPagesFor(s.id);
    setPages([]);
    void fetchPages(s.id);
  };

  const setExcluded = async (sourceId: string, url: string, exclude: boolean) => {
    try {
      const res = await fetch(`/api/ai/website-sources/${sourceId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(exclude ? { exclude_url: url } : { include_url: url }),
      });
      const data = await res.json();
      if (res.ok) {
        toast.success(exclude ? t('pageExcluded') : t('pageIncluded'));
        await Promise.all([fetchSources(true), fetchPages(sourceId, true)]);
      } else {
        toast.error(data.error ?? t('saveFailed'));
      }
    } catch {
      toast.error(t('saveFailed'));
    }
  };

  const statusLabel = (status: string | null) => {
    switch (status) {
      case 'running':
        return t('statusRunning');
      case 'succeeded':
        return t('statusSucceeded');
      case 'partial':
        return t('statusPartial');
      case 'failed':
        return t('statusFailed');
      case 'active':
        return t('pageActive');
      case 'removed':
        return t('pageRemoved');
      case 'excluded':
        return t('pageExcludedStatus');
      case 'no_content':
        return t('pageNoContent');
      default:
        return t('statusNever');
    }
  };

  const scheduleLabel = (s: Schedule) =>
    s === 'daily' ? t('scheduleDaily') : s === 'weekly' ? t('scheduleWeekly') : t('scheduleManual');

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Globe className="h-4 w-4 text-primary" /> {t('title')}
        </CardTitle>
        <CardDescription>{t('description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading ? (
          <div className="flex items-center py-4 text-sm text-muted-foreground">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" /> {t('loading')}
          </div>
        ) : (
          <>
            {sources.length === 0 && editing === null && (
              <p className="text-sm text-muted-foreground">{t('noSources')}</p>
            )}

            {sources.map((s) => {
              const counts = s.last_summary?.counts;
              const errors = s.last_summary?.errors ?? [];
              const running = s.last_status === 'running';
              const siteExcluded = new Set(s.excluded_urls);
              return (
                <div key={s.id} className="space-y-3 rounded-md border border-border p-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <a
                        href={s.start_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex items-center gap-1 truncate text-sm font-medium text-foreground hover:underline"
                      >
                        {s.start_url} <ExternalLink className="h-3 w-3 shrink-0" />
                      </a>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <Badge variant={statusVariant(s.last_status)}>
                          {running && <Loader2 className="mr-1 h-3 w-3 animate-spin" />}
                          {statusLabel(s.last_status)}
                        </Badge>
                        <span>{t('lastSync', { time: fmt(s.last_sync_at) })}</span>
                        <span>· {scheduleLabel(s.schedule)}</span>
                        <span>· {t('maxPagesShort', { count: s.max_pages })}</span>
                      </div>
                    </div>
                    <div className="flex shrink-0 gap-1">
                      {canEdit && (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => void syncNow(s)}
                          disabled={running || syncing === s.id}
                        >
                          {running || syncing === s.id ? (
                            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          ) : (
                            <RefreshCw className="mr-2 h-4 w-4" />
                          )}
                          {t('syncNow')}
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 w-8 p-0"
                        onClick={() => togglePages(s)}
                        title={t('showPages')}
                      >
                        <List className="h-4 w-4" />
                      </Button>
                      {canEdit && (
                        <>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-8 w-8 p-0"
                            onClick={() => openEdit(s)}
                            title={t('edit')}
                          >
                            <Pencil className="h-4 w-4" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-8 w-8 p-0 text-destructive hover:text-destructive"
                            onClick={() => void remove(s)}
                            title={t('delete')}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </>
                      )}
                    </div>
                  </div>

                  {counts && (
                    <div className="grid grid-cols-3 gap-2 text-xs sm:grid-cols-7">
                      {(
                        [
                          ['found', counts.found],
                          ['added', counts.added],
                          ['updated', counts.updated],
                          ['unchanged', counts.unchanged],
                          ['removed', counts.removed],
                          ['failed', counts.failed],
                          ['noContent', counts.noContent],
                        ] as const
                      ).map(([key, value]) => (
                        <div key={key} className="rounded bg-muted/50 px-2 py-1">
                          <div className="text-muted-foreground">{t(`count.${key}`)}</div>
                          <div className="font-medium text-foreground">{value}</div>
                        </div>
                      ))}
                    </div>
                  )}
                  {s.last_summary?.capped && (
                    <p className="text-xs text-muted-foreground">{t('capped')}</p>
                  )}
                  {s.last_summary?.fatal && (
                    <p className="text-xs text-destructive">{s.last_summary.fatal}</p>
                  )}
                  {errors.length > 0 && (
                    <details className="text-xs">
                      <summary className="cursor-pointer text-destructive">
                        {t('failedUrls', { count: errors.length })}
                      </summary>
                      <ul className="mt-2 space-y-1">
                        {errors.map((e) => (
                          <li key={e.url} className="break-all">
                            <span className="text-foreground">{e.url}</span>
                            <span className="text-muted-foreground"> — {e.error}</span>
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}

                  {pagesFor === s.id && (
                    <div className="space-y-2">
                      <p className="text-xs text-muted-foreground">{t('pagesReadOnly')}</p>
                      {pagesLoading ? (
                        <div className="flex items-center text-sm text-muted-foreground">
                          <Loader2 className="mr-2 h-4 w-4 animate-spin" /> {t('loading')}
                        </div>
                      ) : pages.length === 0 ? (
                        <p className="text-sm text-muted-foreground">{t('noPages')}</p>
                      ) : (
                        <ul className="max-h-96 divide-y divide-border overflow-y-auto rounded-md border border-border">
                          {pages.map((p) => {
                            const excluded = siteExcluded.has(p.source_url) || p.sync_status === 'excluded';
                            return (
                              <li key={p.id} className="flex items-center justify-between gap-2 px-3 py-2">
                                <div className="min-w-0">
                                  <div className="truncate text-sm text-foreground">{p.title}</div>
                                  <a
                                    href={p.source_url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="block truncate text-xs text-muted-foreground hover:underline"
                                  >
                                    {p.source_url}
                                  </a>
                                  <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                                    <Badge variant={statusVariant(excluded ? 'excluded' : p.sync_status)}>
                                      {statusLabel(excluded ? 'excluded' : p.sync_status)}
                                    </Badge>
                                    <span>{fmt(p.last_synced_at)}</span>
                                    {p.sync_error && <span>· {p.sync_error}</span>}
                                  </div>
                                </div>
                                {canEdit && (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => void setExcluded(s.id, p.source_url, !excluded)}
                                    title={excluded ? t('includePage') : t('excludePage')}
                                  >
                                    {excluded ? (
                                      <Eye className="mr-1 h-4 w-4" />
                                    ) : (
                                      <EyeOff className="mr-1 h-4 w-4" />
                                    )}
                                    {excluded ? t('includePage') : t('excludePage')}
                                  </Button>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              );
            })}

            {editing !== null && form ? (
              <div className="space-y-3 rounded-md border border-border p-3">
                <div className="space-y-2">
                  <Label htmlFor="ws-start">{t('startUrl')}</Label>
                  <Input
                    id="ws-start"
                    value={form.start_url}
                    onChange={(e) => setForm({ ...form, start_url: e.target.value })}
                    placeholder="https://example.com/"
                    disabled={saving}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="ws-sitemap">{t('sitemapUrl')}</Label>
                  <Input
                    id="ws-sitemap"
                    value={form.sitemap_url}
                    onChange={(e) => setForm({ ...form, sitemap_url: e.target.value })}
                    placeholder={t('sitemapUrlPlaceholder')}
                    disabled={saving}
                  />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="ws-include">{t('includePatterns')}</Label>
                    <Textarea
                      id="ws-include"
                      value={form.include_patterns}
                      onChange={(e) => setForm({ ...form, include_patterns: e.target.value })}
                      placeholder={t('includePatternsPlaceholder')}
                      rows={5}
                      disabled={saving}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="ws-exclude">{t('excludePatterns')}</Label>
                    <Textarea
                      id="ws-exclude"
                      value={form.exclude_patterns}
                      onChange={(e) => setForm({ ...form, exclude_patterns: e.target.value })}
                      rows={5}
                      disabled={saving}
                    />
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">{t('patternsHelp')}</p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="ws-max">{t('maxPages')}</Label>
                    <Input
                      id="ws-max"
                      type="number"
                      min={1}
                      max={1000}
                      value={form.max_pages}
                      onChange={(e) => setForm({ ...form, max_pages: e.target.value })}
                      disabled={saving}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="ws-schedule">{t('schedule')}</Label>
                    <Select
                      value={form.schedule}
                      onValueChange={(v) => v && setForm({ ...form, schedule: v as Schedule })}
                      disabled={saving}
                    >
                      <SelectTrigger id="ws-schedule">
                        <SelectValue>{(v: string) => scheduleLabel(v as Schedule)}</SelectValue>
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="manual">{t('scheduleManual')}</SelectItem>
                        <SelectItem value="daily">{t('scheduleDaily')}</SelectItem>
                        <SelectItem value="weekly">{t('scheduleWeekly')}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <div className="flex justify-end gap-2">
                  <Button variant="ghost" onClick={closeForm} disabled={saving}>
                    {t('cancel')}
                  </Button>
                  <Button onClick={() => void save()} disabled={saving}>
                    {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                    {t('save')}
                  </Button>
                </div>
              </div>
            ) : (
              canEdit && (
                <Button variant="outline" size="sm" onClick={openNew}>
                  <Plus className="mr-2 h-4 w-4" /> {t('addSource')}
                </Button>
              )
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
