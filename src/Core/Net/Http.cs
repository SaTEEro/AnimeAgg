using System;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace AnimeAgg.Core.Net
{
    /// <summary>
    /// Единая точка выхода в сеть для всех провайдеров.
    /// </summary>
    internal static class Http
    {
        public const string UserAgent =
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

        private static readonly HttpClient Client = CreateClient();
        private static readonly HttpClient MediaClient = CreateMediaClient();

        private static HttpClient CreateClient()
        {
            try
            {
                ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12 | SecurityProtocolType.Tls11;
            }
            catch
            {
                // игнорируем: на актуальных ОС TLS уже настроен
            }

            ServicePointManager.DefaultConnectionLimit = 32;

            var handler = new HttpClientHandler
            {
                AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate,
                UseCookies = false,
                AllowAutoRedirect = true
            };

            var client = new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(50) };
            client.DefaultRequestHeaders.TryAddWithoutValidation("User-Agent", UserAgent);
            client.DefaultRequestHeaders.TryAddWithoutValidation(
                "Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,*/*;q=0.8");
            client.DefaultRequestHeaders.TryAddWithoutValidation(
                "Accept-Language", "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7");
            return client;
        }

        public static async Task<string> GetStringAsync(string url, string referer, string origin, CancellationToken ct)
        {
            using (var request = new HttpRequestMessage(HttpMethod.Get, url))
            {
                if (!string.IsNullOrEmpty(referer))
                {
                    request.Headers.TryAddWithoutValidation("Referer", referer);
                }

                if (!string.IsNullOrEmpty(origin))
                {
                    request.Headers.TryAddWithoutValidation("Origin", origin);
                }

                using (var response = await Client
                    .SendAsync(request, HttpCompletionOption.ResponseContentRead, ct)
                    .ConfigureAwait(false))
                {
                    response.EnsureSuccessStatusCode();
                    var bytes = await response.Content.ReadAsByteArrayAsync().ConfigureAwait(false);
                    return Decode(response, bytes);
                }
            }
        }

        /// <summary>Отправляет произвольный запрос (используется прокси внутри WebView2).</summary>
        public static Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            return Client.SendAsync(request, HttpCompletionOption.ResponseContentRead, ct);
        }

        /// <summary>
        /// Отдельный клиент для медиа: CDN отдаёт файл только с «браузерными»
        /// Accept/User-Agent и без таймаута на длинную загрузку.
        /// </summary>
        private static HttpClient CreateMediaClient()
        {
            var handler = new HttpClientHandler
            {
                AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate,
                UseCookies = false,
                AllowAutoRedirect = true
            };

            var client = new HttpClient(handler) { Timeout = Timeout.InfiniteTimeSpan };
            client.DefaultRequestHeaders.TryAddWithoutValidation("User-Agent", UserAgent);
            client.DefaultRequestHeaders.TryAddWithoutValidation(
                "Accept", "video/mp4,video/*;q=0.9,application/octet-stream;q=0.8,*/*;q=0.7");
            client.DefaultRequestHeaders.TryAddWithoutValidation("Accept-Language", "ru-RU,ru;q=0.9");
            return client;
        }

        public static Task<HttpResponseMessage> SendMediaAsync(HttpRequestMessage request, CancellationToken ct)
        {
            return MediaClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
        }

        private static string Decode(HttpResponseMessage response, byte[] bytes)
        {
            // BOM
            if (bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF)
            {
                return Encoding.UTF8.GetString(bytes, 3, bytes.Length - 3);
            }

            if (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE)
            {
                return Encoding.Unicode.GetString(bytes, 2, bytes.Length - 2);
            }

            var charset = response.Content.Headers.ContentType != null
                ? response.Content.Headers.ContentType.CharSet
                : null;

            if (string.IsNullOrWhiteSpace(charset))
            {
                var probe = Encoding.ASCII.GetString(bytes, 0, Math.Min(bytes.Length, 4096));
                var meta = Regex.Match(probe, @"charset\s*=\s*[""']?(?<cs>[A-Za-z0-9_\-]+)", RegexOptions.IgnoreCase);
                if (meta.Success)
                {
                    charset = meta.Groups["cs"].Value;
                }
            }

            if (!string.IsNullOrWhiteSpace(charset))
            {
                charset = charset.Trim().Trim('"', '\'');
                try
                {
                    return Encoding.GetEncoding(charset).GetString(bytes);
                }
                catch (ArgumentException)
                {
                    // неизвестная кодировка — падаем на UTF-8
                }
            }

            return Encoding.UTF8.GetString(bytes);
        }
    }
}
