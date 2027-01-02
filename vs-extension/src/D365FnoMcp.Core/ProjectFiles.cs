using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Microsoft.Win32.SafeHandles;

namespace D365FnoMcp.Core;

/// <summary>A saved metadata file checked against the project it should join.</summary>
/// <param name="Path">The full path the caller gave.</param>
/// <param name="ProjectItem">The project's Content item, e.g. AxClass\MyClass; null when the path is not an AOT file.</param>
/// <param name="AlreadyInProject">True when the project file already lists the item.</param>
/// <param name="Issue">Why the file cannot be added; null when it can.</param>
/// <param name="ResolvedPath">The final path with Windows reparse points resolved; null when path validation fails.</param>
public sealed record ProjectFileCheck(string Path, string? ProjectItem, bool AlreadyInProject, string? Issue, string? ResolvedPath = null)
{
    public bool CanAdd => this.Issue is null && this.ResolvedPath is not null && !this.AlreadyInProject;
}

/// <summary>
/// Checks files that an agent saved under the custom metadata folder before Visual Studio adds them
/// to a Finance and Operations project. Reads only; the project system makes the change.
/// </summary>
public static partial class ProjectFiles
{
    /// <summary>The project's model and the AOT items it lists, read from the .rnrproj on disk.</summary>
    public static (string? Model, IReadOnlySet<string> Items) ReadProject(string projectPath)
    {
        XDocument document = XDocument.Load(projectPath, LoadOptions.None);
        string? model = document.Descendants()
            .FirstOrDefault(element => element.Name.LocalName.Equals("Model", StringComparison.OrdinalIgnoreCase))
            ?.Value
            .Trim();
        var items = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (XElement content in document.Descendants().Where(element => element.Name.LocalName == "Content"))
        {
            string? include = (string?)content.Attribute("Include");
            if (!string.IsNullOrWhiteSpace(include))
            {
                items.Add(include.Replace('/', '\\'));
            }
        }

        return (string.IsNullOrWhiteSpace(model) ? null : model, items);
    }

    /// <summary>
    /// Checks each path: an existing <c>&lt;Package&gt;\&lt;Model&gt;\Ax*\&lt;Name&gt;.xml</c> file of the project's model,
    /// inside <paramref name="customMetadataDirectory"/> when one is set.
    /// </summary>
    public static IReadOnlyList<ProjectFileCheck> Check(string projectPath, IEnumerable<string> paths, string? customMetadataDirectory)
        => Check(projectPath, paths, customMetadataDirectory, ResolveFinalPath);

    internal static IReadOnlyList<ProjectFileCheck> Check(
        string projectPath,
        IEnumerable<string> paths,
        string? customMetadataDirectory,
        Func<string, string> resolveFinalPath)
    {
        (string? model, IReadOnlySet<string> items) = ReadProject(projectPath);
        string? lexicalRoot = string.IsNullOrWhiteSpace(customMetadataDirectory)
            ? null
            : Path.TrimEndingDirectorySeparator(Path.GetFullPath(customMetadataDirectory));
        string? resolvedRoot = lexicalRoot is null
            ? null
            : Path.TrimEndingDirectorySeparator(resolveFinalPath(lexicalRoot));
        return paths.Select(path => CheckOne(path, model, items, lexicalRoot, resolvedRoot, resolveFinalPath)).ToList();
    }

    private static ProjectFileCheck CheckOne(
        string path,
        string? model,
        IReadOnlySet<string> items,
        string? lexicalRoot,
        string? resolvedRoot,
        Func<string, string> resolveFinalPath)
    {
        if (string.IsNullOrWhiteSpace(path) || !Path.IsPathFullyQualified(path))
        {
            return new(path, null, false, "Give the file's full path, as returned in the generated file's target.");
        }

        string full = Path.GetFullPath(path);
        string name = Path.GetFileNameWithoutExtension(full);
        string? folder = Path.GetDirectoryName(full);
        string aotType = folder is null ? string.Empty : Path.GetFileName(folder);
        string? modelFolder = folder is null ? null : Path.GetDirectoryName(folder);
        if (!Path.GetExtension(full).Equals(".xml", StringComparison.OrdinalIgnoreCase) || !AotType().IsMatch(aotType) || !ElementName().IsMatch(name))
        {
            return new(path, null, false, "Not an AOT metadata file: expected <Package>\\<Model>\\Ax<Type>\\<Name>.xml.");
        }

        string projectItem = $"{aotType}\\{name}";
        if (lexicalRoot is not null && !IsDescendant(full, lexicalRoot))
        {
            return new(path, projectItem, false, "The file is outside the custom models folder set in the extension.");
        }

        if (model is null)
        {
            return new(path, projectItem, false, "The project does not name its model.");
        }

        if (modelFolder is null || !Path.GetFileName(modelFolder).Equals(model, StringComparison.OrdinalIgnoreCase))
        {
            return new(path, projectItem, false, $"The file is not in the folder of the project's model '{model}'.");
        }

        if (!File.Exists(full))
        {
            return new(path, projectItem, false, "The file does not exist; save it first.");
        }

        string resolved;
        try
        {
            resolved = resolvedRoot is null ? full : resolveFinalPath(full);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return new(path, projectItem, false, ex.Message);
        }

        if (resolvedRoot is not null && !IsDescendant(resolved, resolvedRoot))
        {
            return new(path, projectItem, false, "The file resolves outside the custom models folder set in the extension.");
        }

        string resolvedName = Path.GetFileNameWithoutExtension(resolved);
        string? resolvedFolder = Path.GetDirectoryName(resolved);
        string resolvedAotType = resolvedFolder is null ? string.Empty : Path.GetFileName(resolvedFolder);
        string? resolvedModelFolder = resolvedFolder is null ? null : Path.GetDirectoryName(resolvedFolder);
        if (!Path.GetExtension(resolved).Equals(".xml", StringComparison.OrdinalIgnoreCase) ||
            !AotType().IsMatch(resolvedAotType) ||
            !ElementName().IsMatch(resolvedName))
        {
            return new(path, null, false, "The resolved file is not an AOT metadata file.");
        }

        if (resolvedModelFolder is null || !Path.GetFileName(resolvedModelFolder).Equals(model, StringComparison.OrdinalIgnoreCase))
        {
            return new(path, $"{resolvedAotType}\\{resolvedName}", false, $"The resolved file is not in the folder of the project's model '{model}'.");
        }

        string resolvedProjectItem = $"{resolvedAotType}\\{resolvedName}";
        return new(path, resolvedProjectItem, items.Contains(resolvedProjectItem), null, resolved);
    }

    private static bool IsDescendant(string path, string root) =>
        path.StartsWith(Path.TrimEndingDirectorySeparator(root) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);

    internal static string ResolveFinalPath(string path)
    {
        string full = Path.GetFullPath(path);
        if (!OperatingSystem.IsWindows())
        {
            return full;
        }

        const uint shareReadWriteDelete = 0x00000001 | 0x00000002 | 0x00000004;
        const uint openExisting = 3;
        const uint backupSemantics = 0x02000000;
        using SafeFileHandle handle = CreateFile(
            full,
            0,
            shareReadWriteDelete,
            IntPtr.Zero,
            openExisting,
            backupSemantics,
            IntPtr.Zero);
        if (handle.IsInvalid)
        {
            throw FinalPathError(full);
        }

        return FinalPath(handle, full);
    }

    private static string FinalPath(SafeFileHandle handle, string full)
    {
        var finalPath = new StringBuilder(512);
        uint length = GetFinalPathNameByHandle(handle, finalPath, (uint)finalPath.Capacity, 0);
        if (length >= (uint)finalPath.Capacity)
        {
            finalPath.EnsureCapacity(checked((int)length + 1));
            length = GetFinalPathNameByHandle(handle, finalPath, (uint)finalPath.Capacity, 0);
        }

        if (length == 0 || length >= (uint)finalPath.Capacity)
        {
            throw FinalPathError(full);
        }

        const string extendedUncPrefix = @"\\?\UNC\";
        const string extendedPrefix = @"\\?\";
        string resolved = finalPath.ToString();
        if (resolved.StartsWith(extendedUncPrefix, StringComparison.OrdinalIgnoreCase))
        {
            return @"\\" + resolved[extendedUncPrefix.Length..];
        }

        return resolved.StartsWith(extendedPrefix, StringComparison.Ordinal)
            ? resolved[extendedPrefix.Length..]
            : resolved;
    }

    // Visual Studio accepts paths, not handles. Pin each component of the resolved path
    // from the volume down, without following new reparse points, until AddFilesAsync returns.
    internal sealed class PathPins : IDisposable
    {
        private readonly Dictionary<string, SafeFileHandle> handles = new(StringComparer.Ordinal);

        public ProjectFileCheck Protect(ProjectFileCheck check)
        {
            if (!OperatingSystem.IsWindows() || !check.CanAdd)
            {
                return check;
            }

            try
            {
                string path = check.ResolvedPath!;
                string current = Path.GetPathRoot(path)!;
                foreach (string part in path[current.Length..].Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
                {
                    current = Path.Combine(current, part);
                    if (!this.handles.ContainsKey(current))
                    {
                        this.Pin(current);
                    }
                }

                return check;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                return check with { Issue = ex.Message, ResolvedPath = null };
            }
        }

        private void Pin(string path)
        {
            const uint readDataOrListDirectory = 1;
            const uint readAttributes = 0x80;
            const uint shareRead = 1;
            const uint openExisting = 3;
            const uint backupSemantics = 0x02000000;
            const uint openReparsePoint = 0x00200000;
            SafeFileHandle handle = CreateFile(path, readDataOrListDirectory | readAttributes, shareRead, IntPtr.Zero,
                openExisting, backupSemantics | openReparsePoint, IntPtr.Zero);
            try
            {
                if (handle.IsInvalid)
                {
                    throw FinalPathError(path);
                }

                const int fileAttributeTagInfo = 9;
                if (!GetFileInformationByHandleEx(handle, fileAttributeTagInfo, out AttributeTagInfo info, Marshal.SizeOf<AttributeTagInfo>()))
                {
                    throw FinalPathError(path);
                }

                bool reparse = (info.Attributes & FileAttributes.ReparsePoint) != 0;
                if ((reparse && (RedirectsName(info.Tag) || !ResolveFinalPath(path).Equals(path, StringComparison.Ordinal))) ||
                    !FinalPath(handle, path).Equals(path, StringComparison.Ordinal))
                {
                    throw new IOException($"The resolved path changed before it could be added: '{path}'.");
                }

                this.handles.Add(path, handle);
            }
            catch
            {
                handle.Dispose();
                throw;
            }
        }

        public void Dispose()
        {
            foreach (SafeFileHandle handle in this.handles.Values)
            {
                handle.Dispose();
            }
        }
    }

    // Win32 IsReparseTagNameSurrogate distinguishes junctions and symbolic links from
    // storage tags such as deduplication or WOF compression. Fail closed on a missing tag.
    internal static bool RedirectsName(uint tag) => tag == 0 || (tag & 0x20000000) != 0;

    [StructLayout(LayoutKind.Sequential)]
    private struct AttributeTagInfo
    {
        public FileAttributes Attributes;
        public uint Tag;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandleEx(
        SafeFileHandle handle, int informationClass, out AttributeTagInfo information, int bufferSize);

    private static IOException FinalPathError(string path)
    {
        int error = Marshal.GetLastWin32Error();
        return new IOException($"Could not resolve the final path of '{path}'.", new Win32Exception(error));
    }

    [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(
        string fileName,
        uint desiredAccess,
        uint shareMode,
        IntPtr securityAttributes,
        uint creationDisposition,
        uint flagsAndAttributes,
        IntPtr templateFile);

    [DllImport("kernel32.dll", EntryPoint = "GetFinalPathNameByHandleW", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder filePath, uint filePathLength, uint flags);

    [GeneratedRegex("^Ax[A-Za-z]+$", RegexOptions.CultureInvariant)]
    private static partial Regex AotType();

    [GeneratedRegex(@"^[A-Za-z_][A-Za-z0-9_.]*$", RegexOptions.CultureInvariant)]
    private static partial Regex ElementName();
}

/// <summary>The open Finance and Operations projects, changed and built through Visual Studio's project system.</summary>
public interface IVisualStudioProjects
{
    /// <summary>
    /// The full path of the open Finance and Operations project: the one named, or the solution's only one.
    /// Throws <see cref="InvalidOperationException"/> with a message for the user when none or several match.
    /// </summary>
    Task<string> FindProjectAsync(string? projectName, CancellationToken cancellationToken);

    /// <summary>Adds the files to the project and saves it, so the project needs no reload.</summary>
    Task AddFilesAsync(string projectPath, IReadOnlyList<string> paths, CancellationToken cancellationToken);

    /// <summary>Builds the project as Visual Studio's Build command does; completes when the build has finished.</summary>
    Task BuildAsync(string projectPath, CancellationToken cancellationToken);
}
