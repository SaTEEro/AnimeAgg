using System;

namespace AnimeAgg.App
{
    /// <summary>
    /// Разбор ссылок animeagg://open/&lt;token&gt;, которые приложение
    /// регистрирует в Windows. Токен — компактный base64url-код из UI.
    /// </summary>
    internal static class ShareLink
    {
        public const string Scheme = "animeagg";

        public static string TokenFromArgument(string value)
        {
            var text = (value ?? string.Empty).Trim().Trim('"');
            if (text.Length == 0)
            {
                return null;
            }

            var prefix = Scheme + "://";
            if (text.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                text = text.Substring(prefix.Length);
                if (text.StartsWith("open/", StringComparison.OrdinalIgnoreCase))
                {
                    text = text.Substring(5);
                }
            }
            else if (!text.StartsWith("agg:", StringComparison.OrdinalIgnoreCase))
            {
                return null;
            }

            return NormalizeToken(text);
        }

        public static string NormalizeToken(string value)
        {
            var token = (value ?? string.Empty).Trim().Trim('"').Trim('/');
            if (token.StartsWith("agg:", StringComparison.OrdinalIgnoreCase))
            {
                token = token.Substring(4);
            }

            if (token.Length < 8)
            {
                return null;
            }

            foreach (var c in token)
            {
                var valid = (c >= 'A' && c <= 'Z') ||
                            (c >= 'a' && c <= 'z') ||
                            (c >= '0' && c <= '9') ||
                            c == '-' ||
                            c == '_';

                if (!valid)
                {
                    return null;
                }
            }

            return token;
        }

        public static string Hash(string token)
        {
            return string.IsNullOrEmpty(token) ? null : "#/open/" + token;
        }

        public static string FindToken(string[] args)
        {
            if (args == null)
            {
                return null;
            }

            foreach (var arg in args)
            {
                var token = TokenFromArgument(arg);
                if (!string.IsNullOrEmpty(token))
                {
                    return token;
                }
            }

            return null;
        }
    }
}
