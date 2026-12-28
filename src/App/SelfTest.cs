using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using AnimeAgg.Core.Model;
using AnimeAgg.Core.Providers;

namespace AnimeAgg.App
{
    /// <summary>
    /// Диагностический режим: AnimeAgg.exe --selftest [путь-к-отчёту]
    /// Проверяет разбор всех разделов каталога, плейлиста и получение видеопотока без запуска UI.
    /// </summary>
    internal static class SelfTest
    {
        public static async Task<int> RunAsync(string[] args)
        {
            var path = args != null && args.Length > 1
                ? args[1]
                : Path.Combine(Path.GetTempPath(), "animeagg-selftest.txt");

            var report = new StringBuilder();
            var exitCode = 0;

            try
            {
                var provider = new AnimeVostProvider();
                report.AppendLine("== AnimeVost ==");

                foreach (var section in provider.Sections)
                {
                    var page = await provider.GetCatalogPageAsync(section, 1, CancellationToken.None).ConfigureAwait(false);
                    report.AppendLine(string.Format(
                        "section {0} ({1}): {2} items on page 1, totalPages={3}",
                        section.Id,
                        section.Name,
                        page.Items.Count,
                        page.TotalPages));

                    foreach (var entry in page.Items.Take(2))
                    {
                        report.AppendLine(string.Format(
                            "  #{0} {1} | {2} | {3}",
                            entry.Position,
                            entry.Title,
                            entry.EpisodeLabel,
                            entry.CoverUrl));
                    }
                }

                var ongoing = provider.Sections.First(s => s.Id == "ongoing");
                var first = await provider.GetCatalogPageAsync(ongoing, 1, CancellationToken.None).ConfigureAwait(false);
                var detail = first.Items[0];

                var info = await provider.GetPlaybackInfoAsync(detail.Url, CancellationToken.None).ConfigureAwait(false);
                report.AppendLine(string.Format(
                    "playback: titleId={0} publisherId={1} aggregator={2} title={3}",
                    info.TitleId,
                    info.PublisherId,
                    info.Aggregator,
                    info.Title));

                var playlist = await provider.GetPlaylistAsync(info, CancellationToken.None).ConfigureAwait(false);

                // Иногда у первого тайтла ещё нет озвучек — берём следующий.
                for (var attempt = 1; attempt < first.Items.Count && playlist.Items.Count == 0; attempt++)
                {
                    detail = first.Items[attempt];
                    info = await provider.GetPlaybackInfoAsync(detail.Url, CancellationToken.None).ConfigureAwait(false);
                    playlist = await provider.GetPlaylistAsync(info, CancellationToken.None).ConfigureAwait(false);
                }

                report.AppendLine(string.Format(
                    "playlist: {0} items, seasons=[{1}], episodes={2}",
                    playlist.Items.Count,
                    string.Join(",", playlist.Items.Select(i => i.Season).Distinct().OrderBy(s => s)),
                    playlist.Items.Select(i => i.Episode).Distinct().Count()));

                if (playlist.Items.Count > 0)
                {
                    var vkId = playlist.Items[0].VkId;
                    var sources = await provider.GetVideoSourcesAsync(vkId, CancellationToken.None).ConfigureAwait(false);
                    report.AppendLine("qualities: " + string.Join(", ", sources.Qualities.Select(q => q.Label)));
                    report.AppendLine("duration: " + sources.Duration + " sec");
                }

                report.AppendLine();
                report.AppendLine("== DreamersCast ==");
                var dreamers = new DreamersCastProvider();
                var watch = System.Diagnostics.Stopwatch.StartNew();
                var dcPage = await dreamers
                    .GetCatalogPageAsync(provider.Sections[0], 1, CancellationToken.None)
                    .ConfigureAwait(false);
                watch.Stop();

                report.AppendLine(string.Format(
                    "section {0}: {1} items, totalPages={2}, indexTime={3:0.0}s",
                    provider.Sections[0].Id,
                    dcPage.Items.Count,
                    dcPage.TotalPages,
                    watch.Elapsed.TotalSeconds));

                foreach (var entry in dcPage.Items.Take(3))
                {
                    report.AppendLine(string.Format(
                        "  #{0} {1} | {2} | {3} | {4}",
                        entry.Position,
                        entry.Title,
                        entry.EpisodeLabel,
                        entry.Status,
                        entry.CoverUrl));
                }

                if (dcPage.Items.Count > 0)
                {
                    foreach (var candidate in dcPage.Items.Take(4))
                    {
                        try
                        {
                            var dcInfo = await dreamers
                                .GetPlaybackInfoAsync(candidate.Url, CancellationToken.None)
                                .ConfigureAwait(false);
                            var dcPlaylist = await dreamers
                                .GetPlaylistAsync(dcInfo, CancellationToken.None)
                                .ConfigureAwait(false);

                            var qualityText = "-";
                            var levelText = "-";
                            if (dcPlaylist.Items.Count > 0)
                            {
                                var dcSources = await dreamers
                                    .GetVideoSourcesAsync(dcPlaylist.Items[0].VkId, CancellationToken.None)
                                    .ConfigureAwait(false);
                                qualityText = string.Join(", ", dcSources.Qualities.Select(q => q.Label));
                                levelText = string.Join(", ", dcSources.Qualities.Select(q => q.Level));
                            }

                            report.AppendLine(string.Format(
                                "dreamers: embed={0}, seasons=[{1}], episodes={2} ({3} ... {4}), qualities={5}, levels={6}",
                                string.IsNullOrEmpty(dcInfo.EmbedUrl) ? "нативный HLS" : dcInfo.EmbedUrl,
                                string.Join(",", dcPlaylist.Items.Select(i => i.Season).Distinct()),
                                dcPlaylist.Items.Count,
                                dcPlaylist.Items.Count > 0 ? dcPlaylist.Items[0].Name : "-",
                                dcPlaylist.Items.Count > 0 ? dcPlaylist.Items[dcPlaylist.Items.Count - 1].Name : "-",
                                qualityText,
                                levelText));
                            break;
                        }
                        catch (Exception ex)
                        {
                            report.AppendLine("dreamers embed (" + candidate.Title + "): " + ex.Message);
                        }
                    }
                }

                report.AppendLine();
                report.AppendLine("== AnimeGO ==");
                var animego = new AnimeGoProvider();
                var agoCandidates = new List<CatalogEntry>();

                foreach (var section in animego.Sections)
                {
                    var page = await animego
                        .GetCatalogPageAsync(section, 1, CancellationToken.None)
                        .ConfigureAwait(false);

                    report.AppendLine(string.Format(
                        "section {0} ({1}): {2} items, totalPages={3}",
                        section.Id,
                        section.Name,
                        page.Items.Count,
                        page.TotalPages));

                    foreach (var entry in page.Items.Take(2))
                    {
                        report.AppendLine(string.Format(
                            "  #{0} {1} | {2} | {3} | {4} | {5}",
                            entry.Position,
                            entry.Title,
                            entry.Year,
                            entry.SeasonLabel,
                            entry.Status,
                            entry.CoverUrl));
                    }

                    agoCandidates.AddRange(page.Items.Take(8));
                }

                if (agoCandidates.Count > 0)
                {
                    var playable = false;
                    var embedded = string.Empty;
                    foreach (var candidate in agoCandidates)
                    {
                        try
                        {
                            var agoInfo = await animego
                                .GetPlaybackInfoAsync(candidate.Url, CancellationToken.None)
                                .ConfigureAwait(false);
                            var agoPlaylist = await animego
                                .GetPlaylistAsync(agoInfo, CancellationToken.None)
                                .ConfigureAwait(false);
                            var agoDescription = await animego
                                .GetDescriptionAsync(candidate.Url, CancellationToken.None)
                                .ConfigureAwait(false);

                            var qualityText = "-";
                            if (agoPlaylist.Items.Count > 0)
                            {
                                var agoSources = await animego
                                    .GetVideoSourcesAsync(agoPlaylist.Items[0].VkId, CancellationToken.None)
                                    .ConfigureAwait(false);
                                qualityText = string.Join(", ", agoSources.Qualities.Select(q => q.Label));
                            }

                            var line = string.Format(
                                "animego ({0}): embed={1}, titleId={2}, pub={3}, aggr={4}, seasons=[{5}], episodes={6}, voices={7}, qualities={8}, description={9} chars",
                                candidate.Title,
                                string.IsNullOrEmpty(agoInfo.EmbedUrl) ? "-" : agoInfo.EmbedUrl,
                                agoInfo.TitleId,
                                agoInfo.PublisherId,
                                agoInfo.Aggregator,
                                string.Join(",", agoPlaylist.Items.Select(i => i.Season).Distinct().OrderBy(s => s)),
                                agoPlaylist.Items.Select(i => i.Episode).Distinct().Count(),
                                agoPlaylist.Items.Select(i => i.VoiceStudio).Distinct().Count(),
                                qualityText,
                                agoDescription.Length);

                            if (!string.IsNullOrEmpty(agoInfo.EmbedUrl))
                            {
                                // Встроенный плеер — запомним, но поищем ещё и нативный CVH.
                                embedded = line;
                                continue;
                            }

                            report.AppendLine(line);
                            playable = true;
                            break;
                        }
                        catch (Exception ex)
                        {
                            report.AppendLine("animego (" + candidate.Title + "): " + ex.Message);
                        }
                    }

                    if (!playable && embedded.Length > 0)
                    {
                        report.AppendLine(embedded + " (встроенный плеер)");
                        playable = true;
                    }

                    if (!playable)
                    {
                        report.AppendLine("animego: ни один из первых тайтлов не отдал видео (возможно, анонсы).");
                    }
                }

                report.AppendLine();
                report.AppendLine("== AniLiberty ==");
                var aniliberty = new AniLibertyProvider();
                var aliCandidates = new List<CatalogEntry>();

                foreach (var section in aniliberty.Sections)
                {
                    var page = await aniliberty
                        .GetCatalogPageAsync(section, 1, CancellationToken.None)
                        .ConfigureAwait(false);

                    report.AppendLine(string.Format(
                        "section {0} ({1}): {2} items, totalPages={3}",
                        section.Id,
                        section.Name,
                        page.Items.Count,
                        page.TotalPages));

                    foreach (var entry in page.Items.Take(2))
                    {
                        report.AppendLine(string.Format(
                            "  #{0} {1} | {2} | {3} | {4} | {5}",
                            entry.Position,
                            entry.Title,
                            entry.Year,
                            entry.SeasonLabel,
                            entry.Status,
                            entry.CoverUrl));
                    }

                    aliCandidates.AddRange(page.Items.Take(6));
                }

                if (aliCandidates.Count > 0)
                {
                    var playable = false;
                    foreach (var candidate in aliCandidates)
                    {
                        try
                        {
                            var aliInfo = await aniliberty
                                .GetPlaybackInfoAsync(candidate.Url, CancellationToken.None)
                                .ConfigureAwait(false);
                            var aliPlaylist = await aniliberty
                                .GetPlaylistAsync(aliInfo, CancellationToken.None)
                                .ConfigureAwait(false);

                            var qualityText = "-";
                            if (aliPlaylist.Items.Count > 0)
                            {
                                var aliSources = await aniliberty
                                    .GetVideoSourcesAsync(aliPlaylist.Items[0].VkId, CancellationToken.None)
                                    .ConfigureAwait(false);
                                qualityText = string.Join(", ", aliSources.Qualities.Select(q => q.Label));
                            }

                            var line = string.Format(
                                "aniliberty ({0}): embed={1}, aggr={2}, seasons=[{3}], episodes={4}, voices={5}, qualities={6}",
                                candidate.Title,
                                string.IsNullOrEmpty(aliInfo.EmbedUrl) ? "-" : aliInfo.EmbedUrl,
                                aliInfo.Aggregator,
                                string.Join(",", aliPlaylist.Items.Select(i => i.Season).Distinct().OrderBy(s => s)),
                                aliPlaylist.Items.Select(i => i.Episode).Distinct().Count(),
                                aliPlaylist.Items.Select(i => i.VoiceStudio).Distinct().Count(),
                                qualityText);

                            report.AppendLine(line);
                            if (aliPlaylist.Items.Count > 0)
                            {
                                playable = true;
                                break;
                            }
                        }
                        catch (Exception ex)
                        {
                            report.AppendLine("aniliberty (" + candidate.Title + "): " + ex.Message);
                        }
                    }

                    if (!playable)
                    {
                        report.AppendLine("aniliberty: ни один из первых тайтлов не отдал видео (возможно, анонсы).");
                    }
                }

                report.AppendLine("RESULT: OK");
            }
            catch (Exception ex)
            {
                exitCode = 1;
                report.AppendLine("RESULT: FAIL");
                report.AppendLine(ex.ToString());
            }

            try
            {
                File.WriteAllText(path, report.ToString(), new UTF8Encoding(false));
            }
            catch
            {
                // отчёт не критичен
            }

            return exitCode;
        }
    }
}
