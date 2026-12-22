using System;
using System.Collections;
using System.Collections.Generic;

namespace AnimeAgg.Core.Providers
{
    /// <summary>
    /// Безопасное чтение значений из структур, полученных JavaScriptSerializer.
    /// </summary>
    internal static class JsonUtil
    {
        public static string GetString(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.TryGetValue(key, out var value) || value == null)
            {
                return string.Empty;
            }

            return Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture) ?? string.Empty;
        }

        public static int GetInt(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.TryGetValue(key, out var value) || value == null)
            {
                return 0;
            }

            if (value is int i)
            {
                return i;
            }

            return int.TryParse(Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture), out var result)
                ? result
                : 0;
        }

        public static long GetLong(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.TryGetValue(key, out var value) || value == null)
            {
                return 0;
            }

            return long.TryParse(Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture), out var result)
                ? result
                : 0;
        }

        public static double GetDouble(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.TryGetValue(key, out var value) || value == null)
            {
                return 0;
            }

            return double.TryParse(
                Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture),
                System.Globalization.NumberStyles.Any,
                System.Globalization.CultureInfo.InvariantCulture,
                out var result)
                ? result
                : 0;
        }

        public static bool GetBool(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.TryGetValue(key, out var value) || value == null)
            {
                return false;
            }

            if (value is bool b)
            {
                return b;
            }

            return bool.TryParse(Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture), out var result) && result;
        }

        public static Dictionary<string, object> GetDictionary(Dictionary<string, object> dict, string key)
        {
            if (dict == null || !dict.TryGetValue(key, out var value))
            {
                return null;
            }

            return value as Dictionary<string, object>;
        }

        public static List<Dictionary<string, object>> GetList(Dictionary<string, object> dict, string key)
        {
            var result = new List<Dictionary<string, object>>();
            if (dict == null || !dict.TryGetValue(key, out var value) || !(value is ArrayList array))
            {
                return result;
            }

            foreach (var item in array)
            {
                if (item is Dictionary<string, object> itemDict)
                {
                    result.Add(itemDict);
                }
            }

            return result;
        }
    }
}
