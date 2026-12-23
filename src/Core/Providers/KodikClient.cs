using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.Linq;
using System.Net.Http;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using AnimeAgg.Core.Model;
using AnimeAgg.Core.Net;
using AnimeAgg.Core.Text;

namespace AnimeAgg.Core.Providers
{
    /// <summary>
    /// Прямой доступ к Kodik: страница плеера содержит подписанные параметры,
    /// а POST /ftor отдаёт ссылки на HLS-потоки. Так Kodik играется нашим
    /// плеером — без iframe, рекламы и чужих элементов управления.
    /// </summary>
    internal static class KodikClient
    {
        private const string BaseUrl = "https://kodikplayer.com";
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };
        private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, KodikSerial> Cache =
            new System.Collections.Concurrent.ConcurrentDictionary<string, KodikSerial>(StringComparer.OrdinalIgnoreCase);

        internal sealed class KodikEpisode
        {
            public int Number { get; set; }
            public string Id { get; set; }
            public string Hash { get; set; }
            public string Title { get; set; }
        }

        internal sealed class KodikTranslation
        {
            public string Id { get; set; }
            public string Title { get; set; }
            public string PageUrl { get; set; }
            /// <summary>"seria" для серии, "video" для фильма.</summary>
            public string Type { get; set; } = "seria";
            public int Season { get; set; }
            public string SeasonTitle { get; set; }
            public Dictionary<string, string> Params { get; set; }
            public List<KodikEpisode> Episodes { get; } = new List<KodikEpisode>();
        }

        internal sealed class KodikSerial
        {
            public string PageUrl { get; set; }
            public string Title { get; set; }
            public bool IsSerial { get; set; }
            public List<KodikTranslation> Translations { get; } = new List<KodikTranslation>();
        }

        public static string Encode(string pageUrl, string episodeId, string episodeHash)
        {
            return "kodik|" + pageUrl + "|" + episodeId + "|" + episodeHash;
        }

        public static bool IsKodik(string vkId)
        {
            return !string.IsNullOrEmpty(vkId) &&
                   vkId.StartsWith("kodik|", StringComparison.OrdinalIgnoreCase);
        }

        public static async Task<KodikSerial> LoadAsync(string pageUrl, string title, CancellationToken ct)
        {
            if (string.IsNullOrWhiteSpace(pageUrl))
            {
                return null;
            }

            if (Cache.TryGetValue(pageUrl, out var cached))
            {
                return cached;
            }

            try
            {
                // Важно: без Referer Kodik выдаёт подписи d=kodikplayer.com/ref=,
                // с которыми /ftor отвечает 200 (иначе 500).
                var html = await Http.GetStringAsync(pageUrl, null, null, ct).ConfigureAwait(false);
                Log("page " + pageUrl + " len=" + (html == null ? 0 : html.Length));

                if (string.IsNullOrWhiteSpace(html))
                {
                    return null;
                }

                var serial = Parse(pageUrl, html, title);
                if (serial == null)
                {
                    Log("parse failed");
                    return null;
                }

                if (serial.IsSerial)
                {
                    await LoadTranslationsAsync(serial, pageUrl, html, ct).ConfigureAwait(false);
                }

                Log("loaded: serial=" + serial.IsSerial + " translations=" + serial.Translations.Count +
                    " episodes=" + serial.Translations.Sum(t => t.Episodes.Count));

                if (serial.Translations.Count == 0 || serial.Translations.All(t => t.Episodes.Count == 0))
                {
                    return null;
                }

                Cache[pageUrl] = serial;
                foreach (var translation in serial.Translations)
                {
                    if (!string.IsNullOrEmpty(translation.PageUrl))
                    {
                        Cache[translation.PageUrl] = serial;
                    }
                }

                return serial;
            }
            catch (Exception ex)
            {
                Log("load err: " + ex.Message);
                Debug.WriteLine("[kodik] load: " + ex.Message);
                return null;
            }
        }

        private static KodikSerial Parse(string pageUrl, string html, string title)
        {
            var paramsJson = Regex.Match(html, @"urlParams\s*=\s*'(?<p>\{[\s\S]*?\})'");
            if (!paramsJson.Success)
            {
                Log("no urlParams");
                return null;
            }

            var parameters = ParseParams(paramsJson.Groups["p"].Value);
            if (parameters == null || !parameters.ContainsKey("d_sign"))
            {
                Log("bad params: null=" + (parameters == null) +
                    " count=" + (parameters == null ? 0 : parameters.Count) +
                    " json=" + paramsJson.Groups["p"].Value.Substring(0, Math.Min(80, paramsJson.Groups["p"].Value.Length)));
                return null;
            }

            var serial = new KodikSerial
            {
                PageUrl = pageUrl,
                Title = title,
                IsSerial = Regex.IsMatch(html, @"data-media-type=""serial""", RegexOptions.IgnoreCase) ||
                           Regex.IsMatch(html, @"class=""[^""]*serial-panel", RegexOptions.IgnoreCase)
            };

            if (!serial.IsSerial)
            {
                var info = ParseSeria(html, pageUrl, parameters);
                if (info != null)
                {
                    serial.Translations.Add(info);
                }

                return serial;
            }

            return serial;
        }

        private static KodikTranslation ParseSeria(string html, string pageUrl, Dictionary<string, string> parameters)
        {
            var id = Regex.Match(html, @"vInfo\.id\s*=\s*'(?<v>\d+)'").Groups["v"].Value;
            var hash = Regex.Match(html, @"vInfo\.hash\s*=\s*'(?<v>[a-f0-9]+)'").Groups["v"].Value;
            if (string.IsNullOrEmpty(id) || string.IsNullOrEmpty(hash))
            {
                return null;
            }

            var type = Regex.Match(html, @"vInfo\.type\s*=\s*'(?<v>[^']+)'").Groups["v"].Value;

            var translation = new KodikTranslation
            {
                Id = Regex.Match(html, @"var\s+translationId\s*=\s*(?<v>\d+)").Groups["v"].Value,
                Title = Decode(Regex.Match(html, @"var\s+translationTitle\s*=\s*""(?<v>[^""]*)""").Groups["v"].Value),
                PageUrl = pageUrl,
                Type = string.IsNullOrEmpty(type) ? "seria" : type,
                Season = 1,
                SeasonTitle = "Сезон 1",
                Params = parameters
            };

            if (string.IsNullOrWhiteSpace(translation.Title))
            {
                translation.Title = "Kodik";
            }

            translation.Episodes.Add(new KodikEpisode
            {
                Number = 1,
                Id = id,
                Hash = hash,
                Title = "Серия 1"
            });

            return translation;
        }

        private static async Task LoadTranslationsAsync(
            KodikSerial serial,
            string pageUrl,
            string html,
            CancellationToken ct)
        {
            var currentId = Regex.Match(pageUrl, @"/serial/(?<id>\d+)").Groups["id"].Value;
            var options = ParseTranslationOptions(html);
            Log("translations options=" + options.Count + " current=" + currentId);

            if (options.Count == 0)
            {
                // Страница без списка озвучек — берём текущую.
                options.Add(new KodikTranslation
                {
                    Id = Regex.Match(html, @"var\s+translationId\s*=\s*(?<v>\d+)").Groups["v"].Value,
                    Title = Decode(Regex.Match(html, @"var\s+translationTitle\s*=\s*""(?<v>[^""]*)""").Groups["v"].Value),
                    PageUrl = pageUrl
                });
            }

            foreach (var translation in options)
            {
                try
                {
                    var translationHtml = html;
                    if (!string.IsNullOrEmpty(translation.PageUrl) &&
                        !string.Equals(translation.PageUrl, pageUrl, StringComparison.OrdinalIgnoreCase))
                    {
                        translationHtml = await Http
                            .GetStringAsync(translation.PageUrl, null, null, ct)
                            .ConfigureAwait(false);
                    }

                    var parametersJson = Regex.Match(translationHtml, @"urlParams\s*=\s*'(?<p>\{[\s\S]*?\})'");
                    if (!parametersJson.Success)
                    {
                        continue;
                    }

                    var parameters = ParseParams(parametersJson.Groups["p"].Value);
                    if (parameters == null || !parameters.ContainsKey("d_sign"))
                    {
                        continue;
                    }

                    translation.Params = parameters;
                    ParseSeason(translationHtml, translation);
                    ParseEpisodes(translationHtml, translation);
                    Log("translation " + translation.Title + " (" + translation.PageUrl + ") len=" +
                        translationHtml.Length + " season=" + translation.Season + " episodes=" + translation.Episodes.Count);

                    if (string.IsNullOrWhiteSpace(translation.Title))
                    {
                        translation.Title = "Kodik";
                    }

                    if (translation.Episodes.Count > 0)
                    {
                        serial.Translations.Add(translation);
                    }
                }
                catch (Exception ex)
                {
                    Debug.WriteLine("[kodik] translation: " + ex.Message);
                }
            }

            // Сохраняем порядок озвучек как на сайте.
            if (serial.Translations.Count == 0 && options.Count > 0 && !string.IsNullOrEmpty(currentId))
            {
                serial.Translations.Add(options[0]);
            }
        }

        private static List<KodikTranslation> ParseTranslationOptions(string html)
        {
            var result = new List<KodikTranslation>();
            var mediaId = Regex.Match(html, @"/serial/(?<id>\d+)").Groups["id"].Value;

            foreach (Match match in Regex.Matches(html, "<option(?<attrs>[^>]*)>", RegexOptions.IgnoreCase))
            {
                var attrs = match.Groups["attrs"].Value;
                var mid = GetAttr(attrs, "data-media-id");
                var mh = GetAttr(attrs, "data-media-hash");
                if (string.IsNullOrEmpty(mid) || string.IsNullOrEmpty(mh))
                {
                    continue;
                }

                var translation = new KodikTranslation
                {
                    Id = GetAttr(attrs, "data-id"),
                    Title = TextUtil.Decode(GetAttr(attrs, "data-title")),
                    PageUrl = BaseUrl + "/serial/" + mid + "/" + mh + "/720p"
                };

                if (result.All(t => !string.Equals(t.PageUrl, translation.PageUrl, StringComparison.OrdinalIgnoreCase)))
                {
                    result.Add(translation);
                }
            }

            return result;
        }

        private static void ParseSeason(string html, KodikTranslation translation)
        {
            var seasonBox = Regex.Match(
                html,
                @"serial-seasons-box[\s\S]*?</select>",
                RegexOptions.IgnoreCase);

            var options = seasonBox.Success
                ? Regex.Matches(seasonBox.Value, "<option(?<attrs>[^>]*)>", RegexOptions.IgnoreCase)
                : Regex.Matches(html, "<option(?<attrs>[^>]*)>", RegexOptions.IgnoreCase);

            foreach (Match match in options)
            {
                var attrs = match.Groups["attrs"].Value;
                var title = TextUtil.Decode(GetAttr(attrs, "data-title"));
                if (title.IndexOf("сезон", StringComparison.OrdinalIgnoreCase) < 0)
                {
                    continue;
                }

                var value = GetAttr(attrs, "value");
                var number = int.TryParse(value, out var parsed) ? parsed : 1;
                if (attrs.IndexOf("selected", StringComparison.OrdinalIgnoreCase) >= 0 || translation.Season == 0)
                {
                    translation.Season = number > 0 ? number : 1;
                    translation.SeasonTitle = title;
                }
            }

            if (translation.Season <= 0)
            {
                translation.Season = 1;
                translation.SeasonTitle = "Сезон 1";
            }
        }

        private static void ParseEpisodes(string html, KodikTranslation translation)
        {
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            foreach (Match match in Regex.Matches(html, "<option(?<attrs>[^>]*)>", RegexOptions.IgnoreCase))
            {
                var attrs = match.Groups["attrs"].Value;
                var id = GetAttr(attrs, "data-id");
                var hash = GetAttr(attrs, "data-hash");
                var title = TextUtil.Decode(GetAttr(attrs, "data-title"));
                if (string.IsNullOrEmpty(id) || string.IsNullOrEmpty(hash) ||
                    title.IndexOf("серия", StringComparison.OrdinalIgnoreCase) < 0)
                {
                    continue;
                }

                if (!seen.Add(id))
                {
                    continue;
                }

                var numberText = GetAttr(attrs, "value");
                if (!int.TryParse(numberText, out var number) || number <= 0)
                {
                    number = translation.Episodes.Count + 1;
                }

                translation.Episodes.Add(new KodikEpisode
                {
                    Number = number,
                    Id = id,
                    Hash = hash,
                    Title = string.IsNullOrWhiteSpace(title) ? "Серия " + number : title
                });
            }

            translation.Episodes.Sort((a, b) => a.Number.CompareTo(b.Number));
        }

        public static async Task<VideoSources> GetSourcesAsync(string vkId, CancellationToken ct)
        {
            var result = new VideoSources();
            if (!IsKodik(vkId))
            {
                return result;
            }

            var parts = vkId.Split('|');
            if (parts.Length < 4)
            {
                return result;
            }

            var pageUrl = parts[1];
            var episodeId = parts[2];
            var episodeHash = parts[3];

            var serial = await LoadAsync(pageUrl, null, ct).ConfigureAwait(false);
            if (serial == null)
            {
                return result;
            }

            var translation = serial.Translations.FirstOrDefault(t =>
                t.Episodes.Any(e => string.Equals(e.Id, episodeId, StringComparison.Ordinal)));
            var parameters = translation != null ? translation.Params : serial.Translations[0].Params;
            if (parameters == null)
            {
                return result;
            }

            var ftorType = translation != null && !string.IsNullOrEmpty(translation.Type)
                ? translation.Type
                : "seria";

            var form = new Dictionary<string, string>
            {
                { "d", Param(parameters, "d") },
                { "d_sign", Param(parameters, "d_sign") },
                { "pd", Param(parameters, "pd") },
                { "pd_sign", Param(parameters, "pd_sign") },
                { "ref", Param(parameters, "ref") },
                { "ref_sign", Param(parameters, "ref_sign") },
                { "bad_user", "false" },
                { "cdn_is_working", "false" },
                { "type", ftorType },
                { "id", episodeId },
                { "hash", episodeHash }
            };

            using (var request = new HttpRequestMessage(HttpMethod.Post, BaseUrl + "/ftor"))
            {
                request.Content = new FormUrlEncodedContent(form);
                request.Headers.TryAddWithoutValidation("X-Requested-With", "XMLHttpRequest");
                request.Headers.TryAddWithoutValidation("Origin", BaseUrl);
                request.Headers.TryAddWithoutValidation("Accept", "application/json, text/javascript, */*; q=0.01");
                request.Headers.Referrer = new Uri(pageUrl);

                using (var response = await Http.SendAsync(request, ct).ConfigureAwait(false))
                {
                    response.EnsureSuccessStatusCode();
                    var json = await response.Content.ReadAsStringAsync().ConfigureAwait(false);
                    var root = Json.Deserialize<Dictionary<string, object>>(json);
                    if (root == null)
                    {
                        return result;
                    }

                    if (root.TryGetValue("links", out var linksValue) &&
                        linksValue is Dictionary<string, object> links)
                    {
                        foreach (var pair in links)
                        {
                            if (!int.TryParse(pair.Key, out var height) || height <= 0)
                            {
                                continue;
                            }

                            var entries = pair.Value as ArrayList;
                            var entry = entries != null && entries.Count > 0
                                ? entries[0] as Dictionary<string, object>
                                : null;
                            if (entry == null)
                            {
                                continue;
                            }

                            var src = JsonUtil.GetString(entry, "src");
                            var url = DecodeLink(src);
                            if (string.IsNullOrWhiteSpace(url) ||
                                result.Qualities.Any(q => q.Height == height))
                            {
                                continue;
                            }

                            result.Qualities.Add(new VideoQuality
                            {
                                Key = "kodik-" + height,
                                Label = height + "p",
                                Height = height,
                                Url = url
                            });
                        }
                    }

                    result.Qualities.Sort((a, b) => b.Height.CompareTo(a.Height));
                }
            }

            return result;
        }

        private static Dictionary<string, string> ParseParams(string json)
        {
            try
            {
                var root = Json.Deserialize<Dictionary<string, object>>(json);
                if (root == null)
                {
                    return null;
                }

                var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                foreach (var pair in root)
                {
                    result[pair.Key] = Convert.ToString(pair.Value, CultureInfo.InvariantCulture) ?? string.Empty;
                }

                return result;
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[kodik] params: " + ex.Message);
                return null;
            }
        }

        private static string DecodeLink(string src)
        {
            if (string.IsNullOrWhiteSpace(src))
            {
                return string.Empty;
            }

            if (src.StartsWith("//", StringComparison.Ordinal) ||
                src.StartsWith("http", StringComparison.OrdinalIgnoreCase))
            {
                return src.StartsWith("//", StringComparison.Ordinal) ? "https:" + src : src;
            }

            try
            {
                var chars = src.ToCharArray();
                for (var i = 0; i < chars.Length; i++)
                {
                    var ch = chars[i];
                    if (ch >= 'A' && ch <= 'Z')
                    {
                        var code = ch + 18;
                        chars[i] = (char)(code > 'Z' ? code - 26 : code);
                    }
                    else if (ch >= 'a' && ch <= 'z')
                    {
                        var code = ch + 18;
                        chars[i] = (char)(code > 'z' ? code - 26 : code);
                    }
                }

                var base64 = new string(chars);
                base64 = base64.PadRight((base64.Length + 3) / 4 * 4, '=');
                var url = Encoding.UTF8.GetString(Convert.FromBase64String(base64));
                return url.StartsWith("//", StringComparison.Ordinal) ? "https:" + url : url;
            }
            catch (Exception ex)
            {
                Debug.WriteLine("[kodik] decode: " + ex.Message);
                return string.Empty;
            }
        }

        private static string GetAttr(string attrs, string name)
        {
            var match = Regex.Match(attrs, name + @"\s*=\s*""(?<v>[^""]*)""", RegexOptions.IgnoreCase);
            return match.Success ? TextUtil.Decode(match.Groups["v"].Value) : string.Empty;
        }

        private static string Decode(string value)
        {
            return TextUtil.Decode(value);
        }

        private static string Param(Dictionary<string, string> parameters, string key)
        {
            return parameters != null && parameters.TryGetValue(key, out var value)
                ? value
                : string.Empty;
        }

        private static void Log(string message)
        {
            if (Environment.GetEnvironmentVariable("ANIMEAGG_KODIK_LOG") != "1")
            {
                return;
            }

            try
            {
                System.IO.File.AppendAllText(
                    System.IO.Path.Combine(System.IO.Path.GetTempPath(), "kodik-debug.log"),
                    DateTime.Now.ToString("HH:mm:ss.fff") + " " + message + Environment.NewLine);
            }
            catch
            {
                // диагностика не критична
            }
        }
    }
}
