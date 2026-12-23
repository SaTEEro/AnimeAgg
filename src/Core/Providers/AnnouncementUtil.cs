using System;
using System.Text.RegularExpressions;

namespace AnimeAgg.Core.Providers
{
    /// <summary>
    /// Признаки анонса на странице источника. Пустой плеер сам по себе анонсом не считается:
    /// у анонса на странице есть статус «Анонс» и/или вместо плеера вставлен трейлер с YouTube.
    /// </summary>
    internal static class AnnouncementUtil
    {
        private static readonly Regex StatusRegex = new Regex(
            @"<span[^>]*>\s*Статус:\s*</span>\s*(?:<[^>]+>\s*)*Анонс",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);

        private static readonly Regex YoutubeRegex = new Regex(
            @"(?:youtube\.com/embed|youtube-nocookie\.com/embed|youtu\.be/)",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);

        public static bool HasAnnouncementStatus(string html)
        {
            return !string.IsNullOrEmpty(html) && StatusRegex.IsMatch(html);
        }

        public static bool HasYoutubeTrailer(string html)
        {
            return !string.IsNullOrEmpty(html) && YoutubeRegex.IsMatch(html);
        }
    }
}
