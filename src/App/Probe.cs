using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using AnimeAgg.Core.Providers;
using AnimeAgg.Core.Services;

namespace AnimeAgg.App
{
    /// <summary>
    /// Диагностический режим тестовой сборки: открывает тайтл на нескольких
    /// источниках и пишет в файл склейку озвучек и выбранные потоки.
    /// </summary>
    internal static class Probe
    {
        public static async Task<int> RunAsync(string[] args)
        {
            if (args.Length < 4)
            {
                Console.Error.WriteLine("Использование: AnimeAgg.exe --probe <файл> <sourceId> <url> [<sourceId2> <url2> ...]");
                return 2;
            }

            var output = args[1];
            var refs = new List<SourceRef>();
            for (var i = 2; i + 1 < args.Length; i += 2)
            {
                refs.Add(new SourceRef
                {
                    SourceId = args[i],
                    DetailUrl = args[i + 1]
                });
            }

            var report = new StringBuilder();
            try
            {
                var service = new PlayerService(ProviderRegistry.All);
                using (var cts = new CancellationTokenSource(TimeSpan.FromSeconds(180)))
                {
                    var session = await service.OpenAsync(refs, 0, cts.Token).ConfigureAwait(false);

                    report.AppendLine("TITLE: " + (session.Playlist != null ? session.Playlist.TitleName : string.Empty));
                    report.AppendLine("ENTRIES: " + session.Entries.Count);
                    foreach (var entry in session.Entries)
                    {
                        report.AppendLine("  " + entry.Provider.Id + " / " + entry.Provider.Name +
                                          " / items=" + (entry.Playlist != null ? entry.Playlist.Items.Count : 0));
                    }

                    report.AppendLine("SEASONS: " + session.Seasons.Count);
                    foreach (var season in session.Seasons)
                    {
                        report.AppendLine("  S" + season.Season + " episodes=" + season.EpisodeCount);
                    }

                    report.AppendLine("EPISODES: " + session.Episodes.Count);

                    var sample = session.Episodes
                        .GroupBy(e => e.Season)
                        .Select(g => g.First())
                        .Take(3)
                        .ToList();

                    foreach (var episode in sample)
                    {
                        report.AppendLine("EPISODE S" + episode.Season + "E" + episode.Episode);
                        foreach (var voice in episode.Voices)
                        {
                            report.AppendLine("  VOICE " + voice.Key + " | " + voice.Label +
                                              " | candidates=" + voice.Candidates.Count + " (" +
                                              string.Join(", ", voice.Candidates.Select(c => c.SourceId)) + ")");
                        }

                        foreach (var voice in episode.Voices.Take(8))
                        {
                            try
                            {
                                var resolved = await service
                                    .GetBestSourcesAsync(session, voice.Key, episode.Season, episode.Episode, cts.Token)
                                    .ConfigureAwait(false);

                                var quality = resolved.Sources.Qualities != null && resolved.Sources.Qualities.Count > 0
                                    ? resolved.Sources.Qualities.Max(q => q.Height) + "p"
                                    : (string.IsNullOrEmpty(resolved.Sources.EmbedUrl) ? "no-quality" : "embed");

                                report.AppendLine("  BEST " + voice.Key + " -> " + resolved.SourceId +
                                                  " (" + quality + ") qualities=" +
                                                  (resolved.Sources.Qualities != null ? resolved.Sources.Qualities.Count : 0));
                            }
                            catch (Exception ex)
                            {
                                report.AppendLine("  BEST " + voice.Key + " -> ERROR " + ex.Message);
                            }
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                report.AppendLine("FATAL: " + ex);
            }

            try
            {
                File.WriteAllText(output, report.ToString(), new UTF8Encoding(false));
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine("Не удалось записать отчёт: " + ex.Message);
                return 3;
            }

            return 0;
        }
    }
}
