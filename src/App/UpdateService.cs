using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;

namespace AnimeAgg.App
{
    /// <summary>
    /// Выбирает способ обновления: git-копия — pull + пересборка,
    /// переносимая сборка — скачивание релиза GitHub.
    /// </summary>
    internal static class UpdateService
    {
        public static Task<UpdateInfo> CheckAsync(string current, CancellationToken ct)
        {
            try
            {
                var appDir = AppDomain.CurrentDomain.BaseDirectory;
                var portable = File.Exists(Path.Combine(appDir, AppInfo.PortableMarker));

                if (portable || !GitUpdater.IsConfigured)
                {
                    return ReleaseUpdater.CheckAsync(current, ct);
                }

                return GitUpdater.CheckAsync(current, ct);
            }
            catch (Exception ex)
            {
                return Task.FromResult(new UpdateInfo
                {
                    Current = current,
                    Kind = "release",
                    Reason = "Не удалось определить способ обновления: " + ex.Message
                });
            }
        }
    }
}
