using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;

namespace AnimeAgg.Core.Text
{
    /// <summary>
    /// Разбор HTML и нормализация названий (для сравнения позиций и исключения дублей).
    /// </summary>
    public static class TextUtil
    {
        private static readonly Regex WhitespaceRegex = new Regex(@"\s+", RegexOptions.Compiled);
        private static readonly Regex TagRegex = new Regex(@"<[^>]+>", RegexOptions.Compiled);
        private static readonly Regex NumberRegex = new Regex(@"\d+", RegexOptions.Compiled);
        private static readonly Regex EnglishOrdinalRegex = new Regex(
            @"\b(?<n>\d+)(?:st|nd|rd|th)\b",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);

        // Приводим числительные к цифрам: «со второго уровня» и «со 2 уровня»
        // должны попадать в один и тот же ключ склейки.
        private static readonly Dictionary<string, string> NumberWords =
            new Dictionary<string, string>(StringComparer.Ordinal)
            {
                { "первый", "1" }, { "первого", "1" }, { "первая", "1" }, { "первое", "1" },
                { "первой", "1" }, { "первом", "1" }, { "первые", "1" }, { "первых", "1" },
                { "второй", "2" }, { "второго", "2" }, { "вторая", "2" }, { "второе", "2" },
                { "втором", "2" }, { "вторые", "2" }, { "вторых", "2" },
                { "третий", "3" }, { "третьего", "3" }, { "третья", "3" }, { "третье", "3" },
                { "третьей", "3" }, { "третьем", "3" }, { "третьи", "3" }, { "третьих", "3" },
                { "четвертый", "4" }, { "четвертого", "4" }, { "четвертая", "4" }, { "четвертое", "4" },
                { "четвертой", "4" }, { "четвертом", "4" }, { "четвертые", "4" }, { "четвертых", "4" },
                { "пятый", "5" }, { "пятого", "5" }, { "пятая", "5" }, { "пятое", "5" },
                { "пятой", "5" }, { "пятом", "5" }, { "пятые", "5" }, { "пятых", "5" },
                { "шестой", "6" }, { "шестого", "6" }, { "шестая", "6" }, { "шестое", "6" },
                { "шестом", "6" }, { "шестые", "6" }, { "шестых", "6" },
                { "седьмой", "7" }, { "седьмого", "7" }, { "седьмая", "7" }, { "седьмое", "7" },
                { "седьмом", "7" }, { "седьмые", "7" }, { "седьмых", "7" },
                { "восьмой", "8" }, { "восьмого", "8" }, { "восьмая", "8" }, { "восьмое", "8" },
                { "восьмом", "8" }, { "восьмые", "8" }, { "восьмых", "8" },
                { "девятый", "9" }, { "девятого", "9" }, { "девятая", "9" }, { "девятое", "9" },
                { "девятой", "9" }, { "девятом", "9" }, { "девятые", "9" }, { "девятых", "9" },
                { "десятый", "10" }, { "десятого", "10" }, { "десятая", "10" }, { "десятое", "10" },
                { "десятой", "10" }, { "десятом", "10" }, { "десятые", "10" }, { "десятых", "10" },
                { "два", "2" }, { "две", "2" }, { "три", "3" }, { "четыре", "4" },
                { "пять", "5" }, { "шесть", "6" }, { "семь", "7" }, { "восемь", "8" },
                { "девять", "9" }, { "десять", "10" }
            };

        /// <summary>Порог схожести названий, при котором считается дубль.</summary>
        public const double DuplicateThreshold = 0.8;

        public static string Decode(string value)
        {
            if (string.IsNullOrEmpty(value))
            {
                return value;
            }

            return WhitespaceRegex.Replace(WebUtility.HtmlDecode(value), " ").Trim();
        }

        public static string StripTags(string value)
        {
            if (string.IsNullOrEmpty(value))
            {
                return value;
            }

            return Decode(TagRegex.Replace(value, " "));
        }

        /// <summary>
        /// Приводит название к сравнимому виду: нижний регистр, ё → е,
        /// только буквы и цифры, одиночные пробелы.
        /// </summary>
        public static string NormalizeTitle(string title)
        {
            if (string.IsNullOrWhiteSpace(title))
            {
                return string.Empty;
            }

            var sb = new StringBuilder(title.Length);
            foreach (var ch in title.Trim().ToLowerInvariant())
            {
                if (ch == 'ё')
                {
                    sb.Append('е');
                }
                else if (char.IsLetterOrDigit(ch))
                {
                    sb.Append(ch);
                }
                else
                {
                    sb.Append(' ');
                }
            }

            var normalized = WhitespaceRegex.Replace(sb.ToString(), " ").Trim();
            var words = normalized.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
            for (var i = 0; i < words.Length; i++)
            {
                if (NumberWords.TryGetValue(words[i], out var number))
                {
                    words[i] = number;
                }
            }

            normalized = string.Join(" ", words);
            return EnglishOrdinalRegex.Replace(normalized, "${n}");
        }

        /// <summary>
        /// Сравнивает названия двух источников. Дубль — если схожесть не меньше
        /// <see cref="DuplicateThreshold"/> и совпадают числовые метки (части/сезоны),
        /// чтобы не склеивать «Клевер» и «Клевер 2».
        /// </summary>
        public static bool IsSameTitle(string first, string second)
        {
            var a = NormalizeTitle(first);
            var b = NormalizeTitle(second);
            if (a.Length == 0 || b.Length == 0)
            {
                return false;
            }

            if (string.Equals(a, b, StringComparison.Ordinal))
            {
                return true;
            }

            if (!string.Equals(NumericKey(a), NumericKey(b), StringComparison.Ordinal))
            {
                return false;
            }

            var shortest = Math.Min(a.Length, b.Length);
            var threshold = shortest < 8 ? 0.9 : DuplicateThreshold;
            return Similarity(a, b) >= threshold;
        }

        /// <summary>
        /// Проверяет, что fullTitle — это baseTitle с уточняющим подзаголовком
        /// (через двоеточие, тире, запятую или скобку). Нужно для длинных
        /// названий, где один источник добавляет подзаголовок, а другой нет.
        /// </summary>
        public static bool IsSubtitleExtension(string baseTitle, string fullTitle)
        {
            if (string.IsNullOrWhiteSpace(baseTitle) || string.IsNullOrWhiteSpace(fullTitle))
            {
                return false;
            }

            var baseText = baseTitle.Trim().TrimEnd(':', '-', '—', '–', ',', '.', '|', '/', '\\');
            var fullText = fullTitle.Trim();

            // Для коротких названий суффикс после двоеточия чаще означает
            // отдельный фильм/спин-офф, поэтому правило применяем только к длинным.
            if (baseText.Length < 20 || fullText.Length <= baseText.Length)
            {
                return false;
            }

            if (!fullText.StartsWith(baseText, StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            var index = baseText.Length;
            while (index < fullText.Length && char.IsWhiteSpace(fullText[index]))
            {
                index++;
            }

            if (index >= fullText.Length)
            {
                return false;
            }

            var separator = fullText[index];
            return separator == ':' || separator == '-' || separator == '—' || separator == '–' ||
                   separator == ',' || separator == '|' || separator == '/' || separator == '\\' ||
                   separator == '(' || separator == '[' || separator == '.';
        }

        /// <summary>Числовая метка названия (номера сезонов/частей), отсортированная.</summary>
        public static string NumericKey(string normalizedTitle)
        {
            var numbers = NumberRegex.Matches(normalizedTitle)
                .Cast<Match>()
                .Select(m => m.Value)
                .OrderBy(v => v, StringComparer.Ordinal)
                .ToList();

            return numbers.Count == 0 ? string.Empty : string.Join(",", numbers);
        }

        /// <summary>
        /// Схожесть нормализованных названий: максимум из редакционного расстояния
        /// и коэффициента Жаккара по словам.
        /// </summary>
        public static double Similarity(string first, string second)
        {
            var a = NormalizeTitle(first);
            var b = NormalizeTitle(second);
            if (a.Length == 0 || b.Length == 0)
            {
                return 0;
            }

            if (string.Equals(a, b, StringComparison.Ordinal))
            {
                return 1;
            }

            var max = Math.Max(a.Length, b.Length);
            if (Math.Abs(a.Length - b.Length) > max * 0.5)
            {
                return 0;
            }

            var distance = Levenshtein(a, b);
            var ratio = 1.0 - (double)distance / max;
            var jaccard = TokenSimilarity(a, b);
            return Math.Max(ratio, jaccard);
        }

        private static double TokenSimilarity(string a, string b)
        {
            var first = new HashSet<string>(a.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries));
            var second = new HashSet<string>(b.Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries));
            if (first.Count == 0 || second.Count == 0)
            {
                return 0;
            }

            var intersection = first.Count(second.Contains);
            var union = first.Count + second.Count - intersection;
            return union == 0 ? 0 : (double)intersection / union;
        }

        private static int Levenshtein(string a, string b)
        {
            if (a.Length == 0)
            {
                return b.Length;
            }

            if (b.Length == 0)
            {
                return a.Length;
            }

            var previous = new int[b.Length + 1];
            var current = new int[b.Length + 1];

            for (var j = 0; j <= b.Length; j++)
            {
                previous[j] = j;
            }

            for (var i = 1; i <= a.Length; i++)
            {
                current[0] = i;
                for (var j = 1; j <= b.Length; j++)
                {
                    var cost = a[i - 1] == b[j - 1] ? 0 : 1;
                    current[j] = Math.Min(
                        Math.Min(current[j - 1] + 1, previous[j] + 1),
                        previous[j - 1] + cost);
                }

                var swap = previous;
                previous = current;
                current = swap;
            }

            return previous[b.Length];
        }

        public static string AbsoluteUrl(string baseUrl, string url)
        {
            if (string.IsNullOrWhiteSpace(url))
            {
                return string.Empty;
            }

            url = url.Trim();
            if (url.StartsWith("//"))
            {
                return "https:" + url;
            }

            if (url.StartsWith("http://") || url.StartsWith("https://"))
            {
                return url;
            }

            if (!baseUrl.EndsWith("/"))
            {
                baseUrl += "/";
            }

            return new Uri(new Uri(baseUrl), url).ToString();
        }
    }
}
