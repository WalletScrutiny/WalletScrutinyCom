import { wsIcon } from './icon.mjs';
import { uploadToBlossom } from './blossom-utils.mjs';
import {
  formatFileSize,
  updateDomElementInClass,
  getVersionFromFilename,
  calculateFileHash,
  isPageForAppId,
  getPlatformFromFilename,
  expandDroppedFile,
  resolveApkInfoFromProcessedFiles,
  resolveCompleteApkInfoFromProcessedFiles,
  PENDING_ASSET_FILES_KEY,
  isAndroidApkUpload,
  isAndroidApkFileName,
  canRegisterOrVerifyAndroidUpload,
  getAndroidUploadBlockingMessage,
  populateApkInfoForAndroidUpload
} from './drag-and-drop-utils.mjs';
import { isDebugEnv } from './verifications_common.mjs';
import { renderDropPanelResult } from './drop-panel.mjs';
import { escapeHtml } from './html-utils.mjs';

const uploadsActivated = true;
const maxFileSize = 500;  // MB

window.addEventListener("verificationsUILoaded", async function () {
  initializeDragAndDrop();
});

function scrollToVersion(version) {
  const versionId = `version-${version.replace(/\./g, '-')}`; // Generate row ID

  const observer = new MutationObserver((mutations, obs) => {
    const showMoreButton = document.getElementById('show-more-link');
    const targetElement = document.getElementById(versionId);

    // Row is visible, we can directly scroll to it
    if (targetElement?.offsetParent) {
      obs.disconnect();
      targetElement.scrollIntoView({ block: 'center' });
      targetElement.classList.add('highlightRow');
    } else if (showMoreButton != null) {
      obs.disconnect();

      if (targetElement && !targetElement.offsetParent)
        // Row is hidden, we need to expand the table
        if (showMoreButton) {
          showMoreButton.click(); // Expand the table
        }

      // Wait for the table to expand, then scroll to and highlight the target row
      setTimeout(() => {
        const updatedTarget = document.getElementById(versionId);
        if (updatedTarget) {
          updatedTarget.scrollIntoView({ block: 'center' });
          updatedTarget.classList.add('highlightRow');

        } else {
          console.warn(`No table row found for version: ${version}`);
        }
      }, 500);
    }
  });

  observer.observe(document.body, { childList: true, subtree: true });
}

function initializeDragAndDrop() {
  const dropAreas = document.getElementsByClassName('drop-areas');
  const fileElems = document.getElementsByClassName('fileElems');

  Array.from(dropAreas).forEach(dropArea => {
    preventDefaultDragBehaviors(dropArea);
    setupHighlightEvents(dropArea);
    dropArea.addEventListener('drop', e => processFiles(e.dataTransfer.files, dropArea));
  });

  Array.from(fileElems).forEach(fileElem => {
    fileElem.addEventListener('change', e => processFiles(e.target.files, e.target.closest('.drop-areas')));
  });
}

function preventDefaultDragBehaviors(element) {
  ['dragenter', 'dragover', 'dragleave', 'drop'].forEach(eventName => {
    element.addEventListener(eventName, e => {
      e.preventDefault();
      e.stopPropagation();
    }, false);
  });
}

function setupHighlightEvents(element) {
  ['dragenter', 'dragover'].forEach(eventName => {
    element.addEventListener(eventName, () => element.classList.add('highlight'), false);
  });
  ['dragleave', 'drop'].forEach(eventName => {
    element.addEventListener(eventName, () => element.classList.remove('highlight'), false);
  });
}

function countVerificationEvents(allAssetsInformation) {
  if (!allAssetsInformation?.verifications) {
    return 0;
  }

  let count = 0;
  for (const events of allAssetsInformation.verifications.values()) {
    count += events?.length ?? 0;
  }
  return count;
}

function viewVerificationsCtaHtml(hash, verificationCount) {
  const countLabel = verificationCount === 1
    ? '1 community attestation'
    : `${verificationCount} community attestations`;
  const hint = verificationCount > 0
    ? `This binary already has ${countLabel}`
    : 'This binary already has community attestations';

  return `<a href="/asset/?sha256=${encodeURIComponent(hash)}" class="drop-area-verification-cta">
      <span class="drop-area-verification-cta__icon" aria-hidden="true">${wsIcon('clipboard-check')}</span>
      <span class="drop-area-verification-cta__copy">
        <span class="drop-area-verification-cta__label">View build verifications</span>
        <span class="drop-area-verification-cta__hint">${hint}</span>
      </span>
      <span class="drop-area-verification-cta__arrow" aria-hidden="true">${wsIcon('arrow-right')}</span>
    </a>`;
}

function setHomepageHeroAnalysisMode(dropAreaElement, active) {
  const hero = dropAreaElement.closest('.hero--dynamic');
  if (!hero) {
    return;
  }
  hero.classList.toggle('hero--analysis-active', active);
}

function isPanel(dropAreaElement) {
  return dropAreaElement?.dataset.variant === 'panel';
}

function disableHoverMode(dropAreaElement) {
  setHomepageHeroAnalysisMode(dropAreaElement, true);

  if (isPanel(dropAreaElement)) {
    dropAreaElement.querySelector('#select label').textContent = 'Select another file';
    dropAreaElement.querySelector('.drop-text').textContent = 'or drop it here';
    return;
  }

  const select = dropAreaElement.querySelector('#select');
  select.classList.remove('hover-mode');
  select.classList.add('always-visible');

  const dropText = dropAreaElement.querySelector(".drop-text");
  const selectLabel = dropAreaElement.querySelector("#select label");

  // Change the text after a file is selected or dropped
  dropText.textContent = "Drop another file to verify";
  selectLabel.textContent = "Select a new file";
}

async function setFormFields(hash, fileName, apkInfo) {
  // If we have a form with a sha256 input, set it to the hash
  if (document.getElementById('sha256')) {
    document.getElementById('sha256').value = hash;
  }

  // If we have a form with a appId or version input, set them
  if (document.getElementById('appId') || document.getElementById('version')) {
    if (apkInfo) {
      document.getElementById('appId').value = apkInfo.package;
      document.getElementById('version').value = apkInfo.versionName;
    } else {
      const versionFromFilename = getVersionFromFilename(fileName);
      document.getElementById('version').value = versionFromFilename ? versionFromFilename : '';
    }
  }

  if (document.getElementById('platform')) {
    document.getElementById('platform').value = getPlatformFromFilename(fileName, apkInfo);
  }
}

function getCurrentExtractedFiles() {
  if (window.currentExtractedFiles?.length > 0) {
    return window.currentExtractedFiles;
  }
  if (window.currentFile && window.currentHash) {
    return [{
      data: window.currentFile,
      fileName: window.currentFile.name,
      sha256: window.currentHash
    }];
  }
  return [];
}

function buildActionUrlParams(primaryHash, processedFiles, { appId, version, platform, fileName }) {
  let urlParams = `?sha256=${encodeURIComponent(primaryHash)}`;
  for (const entry of processedFiles.slice(1)) {
    urlParams += `&hash=${encodeURIComponent(entry.sha256)}`;
  }
  for (const entry of processedFiles) {
    urlParams += `&apkFileName=${encodeURIComponent(entry.fileName)}`;
  }
  if (appId) {
    urlParams += `&appId=${encodeURIComponent(appId)}`;
  }
  if (version) {
    urlParams += `&version=${encodeURIComponent(version)}`;
  }
  if (platform) {
    urlParams += `&platform=${encodeURIComponent(platform)}`;
  }
  if (fileName) {
    urlParams += `&fileName=${encodeURIComponent(fileName)}`;
  }
  return urlParams;
}

function walletPageUrl(platform, appId, hash) {
  // No empty segment: "//<appId>/" would be an address on another host.
  const path = [platform, appId].filter(Boolean).map(encodeURIComponent).join('/');
  return `/${path}/?hash=${encodeURIComponent(hash)}`;
}

async function processFiles(files, dropAreaElement) {
  if (files.length > 1) {
    alert('Please select or drop only one file at a time.');
    return;
  }

  const forbiddenExtensions = [
    // Images
    'jpg', 'jpeg', 'png', 'gif', 'bmp', 'tiff', 'ico', 'webp', 'svg',
    'raw', 'heic', 'psd', 'ai',
    // Documents
    'pdf', 'epub', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt',
    'rtf', 'odt', 'ods', 'odp', 'pages', 'numbers', 'keynote',
    // Data and config
    'csv', 'json', 'xml', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'log',
    // Video
    'mp4', 'avi', 'mov', 'mkv', 'wmv', 'flv', 'webm', '3gp', 'mpg', 'mpeg',
    // Audio
    'mp3', 'wav', 'ogg', 'm4a', 'wma', 'flac', 'aac', 'm4b', 'm4p', 'm4v'
  ];
  const extension = files[0].name.split('.').pop().toLowerCase();
  if (forbiddenExtensions.includes(extension)) {
    setHomepageHeroAnalysisMode(dropAreaElement, true);
    updateDomElementInClass('drop-area-textbox', '<p style="color: red;">Only binary files can be verified. Please drop a binary file to verify.</p>', dropAreaElement);
    return;
  }

  document.getElementById('loadingSpinner').style.display = 'block';

  const droppedFile = files[0];

  updateDomElementInClass('drop-area-textbox', '', dropAreaElement);

  disableHoverMode(dropAreaElement);

  try {
    let expanded;
    try {
      expanded = await expandDroppedFile(droppedFile);
    } catch (error) {
      updateDomElementInClass(
        'drop-area-textbox',
        `<p style="color: red;">Could not read the ZIP file: ${escapeHtml(error.message)}</p>`,
        dropAreaElement
      );
      return;
    }

    const processedFiles = [];
    for (const entry of expanded.entries) {
      const sha256 = await calculateFileHash(entry.file);
      processedFiles.push({
        data: entry.file,
        fileName: entry.fileName,
        sha256,
        apkInfo: null
      });
    }

    const isApkBundle = expanded.sourceZip != null && processedFiles.length > 1;

    if (isAndroidApkUpload(processedFiles, isApkBundle)) {
      await populateApkInfoForAndroidUpload(processedFiles);
    }

    const primaryFile = processedFiles[0];
    const primaryHash = primaryFile.sha256;
    const resolvedApkInfo = isAndroidApkUpload(processedFiles, isApkBundle)
      ? resolveCompleteApkInfoFromProcessedFiles(processedFiles)
      : resolveApkInfoFromProcessedFiles(processedFiles);

    const blossomChecks = await Promise.all(
      processedFiles.map(entry => checkFileExistsInBlossom(entry.sha256, true))
    );
    const allAssetsInformation = await getAllAssetInformation({
      sha256: primaryHash,
      singleBatch: true
    });

    setFormFields(primaryHash, primaryFile.fileName, resolvedApkInfo);

    displayAllInfo(dropAreaElement, {
      droppedFile,
      sourceZip: expanded.sourceZip,
      processedFiles,
      isApkBundle,
      allAssetsInformation,
      blossomChecks
    });

    if (allAssetsInformation.assets?.size > 0) {
      try {
        for (const [index, entry] of processedFiles.entries()) {
          if (
            !blossomChecks[index] &&
            (entry.data.size / 1024 / 1024) <= maxFileSize
          ) {
            await uploadToBlossom(entry.data, entry.sha256);
          }
        }
      } catch (error) {
        console.error('Error uploading file to Blossom', error);
      }
    }

    if (uploadsActivated) {
      if (canRegisterOrVerifyAndroidUpload(processedFiles, isApkBundle)) {
        window.currentExtractedFiles = processedFiles;
        window.currentFile = primaryFile.data;
        window.currentHash = primaryHash;
      } else {
        window.currentExtractedFiles = [];
        window.currentFile = null;
        window.currentHash = null;
      }
    }
  } catch (error) {
    console.error('Error processing dropped file', error);
    updateDomElementInClass(
      'drop-area-textbox',
      `<p style="color: red;">Could not process the file: ${escapeHtml(error.message)}</p>`,
      dropAreaElement
    );
  } finally {
    document.getElementById('loadingSpinner').style.display = 'none';
  }
}

async function handleUploadAsset(urlParams) {
  if (!uploadsActivated) {
    return;
  }

  const filesToUpload = getCurrentExtractedFiles();
  if (filesToUpload.length === 0) {
    showToast('No file is available to upload. Please drop the file again.', 'error');
    return;
  }

  const isApkBundle = filesToUpload.length > 1;
  const blockingMessage = getAndroidUploadBlockingMessage(filesToUpload, isApkBundle);
  if (blockingMessage) {
    showToast(blockingMessage, 'error');
    return;
  }

  try {
    const oversizedFiles = filesToUpload.filter(file => (file.data.size / 1024 / 1024) > maxFileSize);
    if (oversizedFiles.length > 0) {
      showToast('Some files are too large to be uploaded, but you can still register them on Nostr.', 'info');
      await new Promise(resolve => setTimeout(resolve, 6000));
    } else {
      document.getElementById('loadingSpinner').style.display = 'block';
      for (const file of filesToUpload) {
        if ((file.data.size / 1024 / 1024) <= maxFileSize) {
          await uploadToBlossom(file.data, file.sha256);
        }
      }
      document.getElementById('loadingSpinner').style.display = 'none';
      showToast(
        filesToUpload.length > 1
          ? 'The files have been correctly uploaded to our server. You can now register them on Nostr.'
          : 'The file has been correctly uploaded to our server. You can now register it on Nostr.'
      );
    }

    sessionStorage.setItem(
      PENDING_ASSET_FILES_KEY,
      JSON.stringify(filesToUpload.map(file => ({
        sha256: file.sha256,
        fileName: file.fileName,
        uploaded: oversizedFiles.length === 0
      })))
    );

    window.location.href = `/new_asset/${urlParams}`;
  } catch (error) {
    document.getElementById('loadingSpinner').style.display = 'none';
    showToast('It was impossible to upload the file to our server. Please try again.', 'error');
  }
}

async function displayAllInfo(dropAreaElement, {
  droppedFile,
  sourceZip,
  processedFiles,
  isApkBundle,
  allAssetsInformation,
  blossomChecks
}) {
  const primaryFile = processedFiles[0];
  const hash = primaryFile.sha256;
  const isAndroidUpload = isAndroidApkUpload(processedFiles, isApkBundle);
  const blockingMessage = getAndroidUploadBlockingMessage(processedFiles, isApkBundle);
  const completeApkInfo = resolveCompleteApkInfoFromProcessedFiles(processedFiles);
  const apkInfo = isAndroidUpload ? completeApkInfo : resolveApkInfoFromProcessedFiles(processedFiles);
  const file = droppedFile;
  const fileExistsInBlossomServer = blossomChecks.every(exists => exists);
  let appTitle = null;
  let appId = null;
  let version = null;
  let verdict = null;
  let date = null;
  let platform = null;

  const firstVerification = allAssetsInformation.verifications.size > 0
    ? allAssetsInformation.verifications.values().next().value[0]
    : null;

  let appInfoFromNostr = null;
  if (firstVerification) {
    appInfoFromNostr = getAppInfoFromEventInfo(firstVerification);
  }

  if (appInfoFromNostr?.version && !isPanel(dropAreaElement)) {
    scrollToVersion(appInfoFromNostr.version);
  }

  if (appInfoFromNostr) {
    appId = appInfoFromNostr.appId ?? null;
    version = appInfoFromNostr.version ?? null;
  } else if (apkInfo) {
    appId = apkInfo.package ?? null;
    version = apkInfo.versionName ?? null;
  }

  const app = window.wallets.find(it => it.appId === appId) ?? null;  // Get internal info

  verdict     = appInfoFromNostr?.verdict ?? null;
  date        = appInfoFromNostr?.createdAt ?? null;
  platform    = appInfoFromNostr?.platform || app?.folder || null;  // a missing tag reads as ''
  appTitle    = apkInfo?.application?.label?.[0] ?? app?.title ?? appId;

  const platformLegacy = ['linux', 'windows', 'macos'].includes(platform) ? 'desktop' : platform;

  if (isPanel(dropAreaElement)) {
    paintPanel(dropAreaElement, {
      droppedFile, sourceZip, processedFiles, isApkBundle, allAssetsInformation,
      blockingMessage, apkInfo, app, appId, appTitle, version, platform, platformLegacy
    });
    return;
  }

  // Titles in window.wallets are already HTML ("&amp;"); all other values are plain text.
  const appTitleHtml = appTitle && appTitle === app?.title ? appTitle : escapeHtml(appTitle ?? '');
  let fileInfoHtml = `<h3>${appTitleHtml}</h3>`;

  if (appId) {
    fileInfoHtml += `<strong>App ID:</strong> ${escapeHtml(appId)}<br>`;
  }
  if (version) {
    fileInfoHtml += `<strong>Version:</strong> ${escapeHtml(version)}<br>`;
  }
  if (verdict) {
    fileInfoHtml += `<strong>Verdict:</strong><span class="verdict ${escapeHtml(verdict)}">${escapeHtml(verdict)}</span><br>`;
  }
  if (date) {
    fileInfoHtml += `<strong>Date:</strong> ${escapeHtml(date)}<br>`;
  }

  if (isApkBundle) {
    fileInfoHtml += `<strong>Archive:</strong> ${escapeHtml(sourceZip.name)}<br>`;
    fileInfoHtml += `<strong>APK files:</strong> ${processedFiles.length}<br>`;
    fileInfoHtml += '<ul>';
    for (const entry of processedFiles) {
      const tooLarge = (entry.data.size / 1024 / 1024) > maxFileSize;
      fileInfoHtml += `<li><strong>${escapeHtml(entry.fileName)}</strong> (${formatFileSize(entry.data.size)}${tooLarge ? ` <span style="color: red;">(upload size limit is ${maxFileSize} MB)</span>` : ''})<br><strong>SHA-256:</strong> ${entry.sha256}</li>`;
    }
    fileInfoHtml += '</ul>';
  } else {
    fileInfoHtml += `<strong>File:</strong> ${file ? escapeHtml(file.name) : 'N/A'}<br>`;
    fileInfoHtml += `<strong>Size:</strong> ${formatFileSize(file.size) ?? 'N/A'} ${(file.size / 1024 / 1024) > maxFileSize ? ` <span style="color: red;">(upload size limit is ${maxFileSize} MB)</span>` : ''}<br>`;
    fileInfoHtml += `<strong>SHA-256:</strong> ${hash}<br>`;
  }

  if (isDebugEnv()) {
    fileInfoHtml += `<strong>${fileExistsInBlossomServer ? 'All files exist in Blossom' : 'Some or all files are missing from Blossom'}</strong> <small>(overrides cache - only shown in debug envs)</small><br>`;
  }

  const missingAndroidMetadata = blockingMessage != null;

  if (missingAndroidMetadata) {
    fileInfoHtml += `<br><p style="color: red;">${escapeHtml(blockingMessage)}</p>`;
  } else if (!appInfoFromNostr && apkInfo) {
    const bundleSuffix = isApkBundle ? ` The ZIP contains <b>${processedFiles.length}</b> APK files whose hashes will be included if you register or verify this asset.` : '';
    fileInfoHtml += '<br>' + (
      app ?
        `<p>This appears to be version <b>${escapeHtml(version)}</b> of <b>${appTitleHtml}</b>, but <b><u>nobody has verified this specific version yet</u></b>.${bundleSuffix}</p>` :
        `<p>This is an APK for an unknown application. You can register it on Nostr so others can try to reproduce it.${bundleSuffix}</p>`);
  } else if (isApkBundle) {
    fileInfoHtml += `<br><p>The ZIP contains <b>${processedFiles.length}</b> APK files. All of their hashes will be included if you register or verify this asset.</p>`;
  }

  fileInfoHtml += '<br>';


  // Adding buttons and related information

  const hasAssets = allAssetsInformation.assets?.size > 0;
  const hasVerifications = allAssetsInformation.verifications?.size > 0;
  const verificationCount = countVerificationEvents(allAssetsInformation);

  const platformFromFile = getPlatformFromFilename(primaryFile.fileName, apkInfo);
  const urlParams = buildActionUrlParams(hash, processedFiles, {
    appId,
    version,
    platform: platformFromFile ?? platform,
    fileName: isApkBundle ? sourceZip.name : file.name
  });

  let actionsHtml = '';

  if (missingAndroidMetadata) {
    if (hasVerifications) {
      fileInfoHtml += viewVerificationsCtaHtml(hash, verificationCount);
    } else if (hasAssets) {
      actionsHtml += `<li>This asset is <a href="/asset/?sha256=${encodeURIComponent(hash)}">already registered in Nostr</a>.</li>`;
    }
  } else if (!hasAssets && !hasVerifications) {
    if (window.location.pathname !== '/new_asset/') {
      actionsHtml += `<li><a href="#" class="btn btn-small register-asset">Register this new asset</a> on Nostr so others can try to reproduce the build process.</li>`;
    }
    actionsHtml += `<li><a href="/new_verification/${escapeHtml(urlParams)}" class="btn btn-small">Create a verification</a> for this file so others can see if you were able to reproduce it or not.</li>`;
  } else if (hasAssets && !hasVerifications) {
    actionsHtml += `<li>This asset is <a href="/asset/?sha256=${encodeURIComponent(hash)}">already registered in Nostr</a>, but nobody tried to create a <b>verification</b> yet.`;
    actionsHtml += ` You can <a href="/new_verification/${escapeHtml(urlParams)}" class="btn btn-small">create one</a> yourself.`;
    actionsHtml += `</li>`;
  } else if (hasVerifications) {
    fileInfoHtml += viewVerificationsCtaHtml(hash, verificationCount);
    actionsHtml += `<li>You can also <a href="/new_verification/${escapeHtml(urlParams)}" class="btn btn-small">create a new verification</a>.</li>`;
  }

  if (app && !isPageForAppId(appId)) {
    actionsHtml += `<li>You can go to the <a href="${escapeHtml(walletPageUrl(platformLegacy, appId, hash))}" class="btn btn-small">${appTitleHtml} page</a> to see all the information about this app.</li>`;
  }

  actionsHtml += `<li>Check out <a href="/verifications/" class="btn btn-small" target="_blank">How Verifications Work</a>.</li>`;

  if (actionsHtml) {
    fileInfoHtml += `<ul class="drop-area-actions">${actionsHtml}</ul>`;
  }

  updateDomElementInClass('drop-area-textbox', fileInfoHtml, dropAreaElement);
  dropAreaElement.querySelector('.register-asset')?.addEventListener('click', event => {
    event.preventDefault();
    handleUploadAsset(urlParams);
  });
}

function allVerificationEvents(allAssetsInformation) {
  const seen = new Set();
  const events = [];
  for (const list of allAssetsInformation?.verifications?.values() ?? []) {
    for (const event of list ?? []) {
      if (!seen.has(event.id)) {
        seen.add(event.id);
        events.push(event);
      }
    }
  }
  return events;
}

/**
 * Selects [version] in the Build Verifications section above the panel and scrolls to the
 * build holding the file with [hash], outlined, or to the version when no build lists it.
 */
function showVersionInBuildVerifications(dropAreaElement, version, hash) {
  const step = dropAreaElement.closest('.build-verifications-step') ?? document;
  // The section repaints when fresher data arrives, so find the stone again on click.
  const findStone = () => [...step.querySelectorAll('.build-verifications .bv-stone[data-version-key]')]
    .find(candidate => candidate.dataset.versionKey === version);
  if (!findStone()) {
    return null;
  }
  return () => {
    findStone()?.click();
    const build = [...step.querySelectorAll('.build-verifications .bv-file__hash-text')]
      .find(code => code.title === hash)?.closest('.bv-build');
    build?.classList.add('drop-panel-match');
    (build ?? step.querySelector('.build-verifications .bv-selected'))
      ?.scrollIntoView({ block: build ? 'center' : 'start', behavior: 'smooth' });
  };
}

function paintPanel(dropAreaElement, {
  droppedFile, sourceZip, processedFiles, isApkBundle, allAssetsInformation,
  blockingMessage, apkInfo, app, appId, appTitle, version, platform, platformLegacy
}) {
  const primaryFile = processedFiles[0];
  const hash = primaryFile.sha256;
  const pageAppId = dropAreaElement.dataset.appId || null;

  // Registered but not verified: the registration still says which app and version it is.
  if (!version && allAssetsInformation.assets?.size > 0) {
    const assetEvent = (allAssetsInformation.assets.get(hash) ?? allAssetsInformation.assets.values().next().value)?.[0];
    const assetInfo = assetEvent ? getAppInfoFromEventInfo(assetEvent) : null;
    if (assetInfo?.appId) {
      appId = assetInfo.appId;
      version = assetInfo.version ?? null;
      app = window.wallets.find(it => it.appId === appId) ?? null;
      appTitle = app?.title ?? appTitle ?? appId;
      platform = assetInfo.platform || app?.folder || platform;
      platformLegacy = ['linux', 'windows', 'macos'].includes(platform) ? 'desktop' : platform;
    }
  }
  const isThisWallet = appId ? appId === pageAppId : null;
  const urlParams = buildActionUrlParams(hash, processedFiles, {
    appId: appId ?? pageAppId,
    version,
    platform: getPlatformFromFilename(primaryFile.fileName, apkInfo) ?? platform,
    fileName: isApkBundle ? sourceZip.name : droppedFile.name
  });
  const verifications = allVerificationEvents(allAssetsInformation);
  const assetUrl = `/asset/?sha256=${encodeURIComponent(hash)}`;
  const otherWalletUrl = app && isThisWallet === false
    ? walletPageUrl(platformLegacy, appId, hash)
    : null;

  renderDropPanelResult(dropAreaElement.querySelector('.drop-area-textbox'), {
    files: processedFiles.map(entry => ({ fileName: entry.fileName, size: entry.data.size, sha256: entry.sha256 })),
    archiveName: isApkBundle ? sourceZip.name : null,
    appTitle: isThisWallet === false && !app ? appId : appTitle,
    appId,
    version,
    verifications,
    hasAsset: allAssetsInformation.assets?.size > 0,
    blockingMessage,
    isThisWallet,
    otherWalletUrl,
    assetUrl,
    newVerificationUrl: `/new_verification/${urlParams}`,
    onRegister: window.location.pathname === '/new_asset/' ? null : () => handleUploadAsset(urlParams),
    onShowVerifications: isThisWallet && version ? showVersionInBuildVerifications(dropAreaElement, version, hash) : null,
    maxFileSize
  });
}

window.maxFileSize = maxFileSize;
window.calculateFileHash = calculateFileHash;
window.expandDroppedFile = expandDroppedFile;
window.PENDING_ASSET_FILES_KEY = PENDING_ASSET_FILES_KEY;
window.isAndroidApkFileName = isAndroidApkFileName;
window.populateApkInfoForAndroidUpload = populateApkInfoForAndroidUpload;
window.getAndroidUploadBlockingMessage = getAndroidUploadBlockingMessage;
window.canRegisterOrVerifyAndroidUpload = canRegisterOrVerifyAndroidUpload;