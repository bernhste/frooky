// What benchmarks/install-*.ts hooks by its exact name. Each class implements the method of the case itself, and each name exists on
// Android 15 and 16, or on iOS 27 devices and in the Simulator.
const words = (text: string): string[] => text.trim().split(/\s+/);

// Each class implements toString().
export const JAVA_CLASSES = words(`
  java.net.URL java.io.File java.util.UUID java.security.MessageDigest java.security.Provider android.content.Intent
  android.os.Bundle android.net.NetworkInfo android.database.sqlite.SQLiteDatabase android.nfc.Tag
  android.content.AttributionSource android.content.ClipData android.content.ComponentName
  android.content.ContentProviderOperation android.content.ContentValues android.content.Loader android.content.PeriodicSync
  android.content.SyncAdapterType android.content.SyncStats android.content.UriPermission android.content.pm.ActivityInfo
  android.content.pm.ApplicationInfo android.content.pm.FeatureInfo android.content.pm.ModuleInfo
  android.content.pm.PackageInfoLite android.content.pm.PermissionGroupInfo android.content.pm.ProviderInfo
  android.content.pm.ServiceInfo android.content.pm.ShortcutInfo android.content.pm.SuspendDialogInfo
  android.content.pm.UserPackage android.content.pm.VerifierDeviceIdentity android.content.pm.verify.domain.DomainVerificationInfo
  android.content.res.ApkAssets android.content.res.ColorStateList android.content.res.Configuration android.content.res.ObbInfo
  android.content.res.TypedArray android.graphics.ColorSpace android.graphics.Matrix android.graphics.PointF
  android.graphics.RectF android.graphics.drawable.Icon android.graphics.fonts.FontStyle android.graphics.text.LineBreakConfig
  android.location.Geofence android.location.LocationTime android.util.DisplayMetrics android.util.IntArray
  android.util.LongArrayQueue android.util.LongSparseLongArray android.util.MergedConfiguration android.util.Range
  android.util.RecurrenceRule android.util.SizeF android.util.SparseBooleanArray android.util.SparseIntArray
  android.util.TypedValue java.io.ByteArrayOutputStream java.io.ObjectStreamClass java.io.StringWriter java.net.InetAddress
  java.net.InterfaceAddress java.net.Proxy java.net.Socket java.net.URLConnection java.nio.ByteOrder java.nio.DoubleBuffer
  java.nio.IntBuffer java.nio.ShortBuffer java.nio.charset.Charset java.nio.charset.CodingErrorAction
  java.security.AlgorithmParameters java.security.DigestInputStream java.security.SecureRandom java.security.Timestamp
  java.security.cert.CertPath java.security.cert.CollectionCertStoreParameters java.security.cert.PKIXParameters
  java.security.cert.X509CRLEntry java.security.spec.MGF1ParameterSpec java.text.FieldPosition java.time.Duration
  java.time.LocalDate java.time.LocalTime java.time.Period java.time.ZoneId java.time.ZonedDateTime java.time.format.DecimalStyle
  java.time.temporal.ChronoUnit java.time.zone.ZoneOffsetTransition java.time.zone.ZoneRules java.util.BitSet java.util.Currency
  java.util.DoubleSummaryStatistics java.util.Formatter java.util.HexFormat java.util.LongSummaryStatistics java.util.Optional
  java.util.OptionalInt
`);

// Each class implements -description.
export const OBJC_CLASSES = words(`
  NSURL NSData NSDate NSArray NSDictionary NSError NSIndexPath NSURLRequest NSHTTPURLResponse NSTimeZone NSAffineTransform
  NSAsynchronousFetchRequest NSAttributedString NSBatchDeleteRequest NSBatchUpdateRequest NSCalendarDate
  NSCollectionLayoutEdgeSpacing NSCollectionLayoutItem NSCollectionLayoutSize NSCompositeAttributeDescription NSConditionLock
  NSConstraintCacheKey NSCorrectionCheckingResult NSDataAsset NSDateCheckingResult NSDateInterval NSDerivedAttributeDescription
  NSDiffableDataSourceSectionTransaction NSDiffableDataSourceTransaction NSDocumentDifferenceSizeTriple NSEntityMapping
  NSException NSExpressionDescription NSExtensionItem NSFetchIndexElementDescription NSFetchRequestExpression NSFileAccessClaim
  NSFileAccessNode NSFileProviderDomain NSFileProviderExtension NSFileProviderKnownFolderLocations NSFileProviderMovingResponse
  NSFileProviderSearchQuery NSFileVersion NSGlyphNameGlyphInfo NSHTTPCookie2 NSHashTable NSIdentityGlyphInfo NSIndexSet
  NSItemProvider NSKeyedUnarchiver NSLayoutAnchorRule NSLayoutConstraintParser NSLayoutPointRule NSLayoutRectRule
  NSLinkCheckingResult NSLookupMatch NSManagedObjectContext NSManagedObjectModel NSMappingModel NSMergeConflict
  NSMorphologyCustomPronoun NSNetService NSNotificationCenter NSObservableKeyPath NSObserverKeyPath NSOperationQueue NSOrderedSet
  NSOrthographyCheckingResult NSPersistentCloudKitContainerActivityVoucher NSPersistentHistoryChange NSPersistentHistoryResult
  NSPersistentStore NSPersonNameComponents NSPinyinString NSPredicateOperator NSProgress NSProgressSubscriberProxy
  NSPropertyDescription NSPropertyStoreMapping NSPurgeableData NSRecursiveLock NSRegularExpressionCheckingResult NSRunStorage
  NSSecureUnarchiveFromDataTransformer NSSet NSSingleCompletionCheckingResult NSSortDescriptor NSStackLayoutRule
  NSStringDrawingContext NSTextAlternatives NSTextBlockLayoutHelper NSTextCheckingResult NSTextLayoutFragment NSTextList
  NSTextRange NSTextTab NSURLCredential NSURLKeyValuePair NSURLQueryItem
`);

// Each type of Foundation implements hash(into:).
export const SWIFT_TYPES = words(`
  URL Data Date UUID Locale Calendar TimeZone IndexSet URLRequest URLComponents AnySortComparator AttributeContainer
  AttributeScopes.FoundationAttributes.LocalizedNumberFormatAttribute.Value AttributedString.AttributeInvalidationCondition
  AttributedString.MarkdownSourcePosition ByteCountFormatStyle ByteCountFormatStyle.Attributed Calendar.RecurrenceRule
  Calendar.RecurrenceRule.End Calendar.RecurrenceRule.Month CharacterSet ComparableComparator
  CurrencyFormatStyleConfiguration.Presentation CurrencyFormatStyleConfiguration.SignDisplayStrategy
  Date.AnchoredRelativeFormatStyle Date.AttributedStyle Date.ComponentsFormatStyle Date.ComponentsFormatStyle.Field
  Date.ComponentsFormatStyle.Style Date.FormatString Date.FormatStyle Date.FormatStyle.Attributed Date.FormatStyle.DateStyle
  Date.FormatStyle.Symbol Date.FormatStyle.Symbol.CyclicYear Date.FormatStyle.Symbol.Day Date.FormatStyle.Symbol.DayOfYear
  Date.FormatStyle.Symbol.DayPeriod Date.FormatStyle.Symbol.Era Date.FormatStyle.Symbol.Hour
  Date.FormatStyle.Symbol.Hour.AMPMStyle Date.FormatStyle.Symbol.Minute Date.FormatStyle.Symbol.Month
  Date.FormatStyle.Symbol.Quarter Date.FormatStyle.Symbol.Second Date.FormatStyle.Symbol.SecondFraction
  Date.FormatStyle.Symbol.StandaloneMonth Date.FormatStyle.Symbol.StandaloneQuarter Date.FormatStyle.Symbol.StandaloneWeekday
  Date.FormatStyle.Symbol.TimeZone Date.FormatStyle.Symbol.VerbatimHour Date.FormatStyle.Symbol.VerbatimHour.Clock
  Date.FormatStyle.Symbol.VerbatimHour.HourCycle Date.FormatStyle.Symbol.Week Date.FormatStyle.Symbol.Weekday
  Date.FormatStyle.Symbol.Year Date.FormatStyle.Symbol.YearForWeekOfYear Date.FormatStyle.TimeStyle Date.HTTPFormatStyle
  Date.ISO8601FormatStyle Date.IntervalFormatStyle Date.ParseStrategy Date.RelativeFormatStyle
  Date.RelativeFormatStyle.Presentation Date.RelativeFormatStyle.UnitsStyle Date.VerbatimFormatStyle
  Date.VerbatimFormatStyle.Attributed DateComponents DateComponents.HTTPFormatStyle DateComponents.ISO8601FormatStyle DateInterval
  DescriptiveNumberFormatConfiguration.Presentation DiscontiguousAttributedSubstring FloatingPointFormatStyle
  FloatingPointFormatStyle.Attributed FloatingPointFormatStyle.Currency FloatingPointFormatStyle.Percent
  FloatingPointParseStrategy FormatStyleCapitalizationContext IndexPath IntegerFormatStyle IntegerFormatStyle.Attributed
  IntegerFormatStyle.Currency IntegerFormatStyle.Percent IntegerParseStrategy ListFormatStyle Locale.Collation Locale.Components
  Locale.Currency Locale.Language Locale.Language.Components Locale.LanguageCode Locale.MeasurementSystem Locale.NumberingSystem
  Locale.Region Locale.Region.Category Locale.Script Locale.Subdivision Locale.Variant LocalePreferences.ICUSymbolsAndStrings
`);

export const ANDROID_FUNCTIONS: Record<string, string[]> = {
  "libcrypto.so": words(
    "EVP_DigestInit_ex BN_get_rfc3526_prime_3072 EVP_CIPHER_CTX_cipher EVP_HPKE_KEY_private_key EVP_PKEY_print_params EVP_sha1_final_with_secret_suffix X509_CRL_add_ext X509_PUBKEY_get0_public_key X509_STORE_CTX_set_verify_cb X509_get_issuer_name",
  ),
  "libssl.so": words(
    "SSL_CTX_new SSL_CREDENTIAL_set1_cert_chain SSL_CTX_sess_accept SSL_CTX_set_max_cert_list SSL_CTX_use_certificate_chain_file SSL_can_release_private_key SSL_get_early_data_reason SSL_get_wfd SSL_set_alpn_protos SSL_set_tmp_dh",
  ),
  "libsqlite.so": words(
    "sqlite3_open sqlite3_bind_null sqlite3_column_bytes16 sqlite3_database_file_object sqlite3_free sqlite3_mutex_free sqlite3_result_error_nomem sqlite3_status64 sqlite3_trace sqlite3_vfs_find",
  ),
  "libz.so": words("crc32 deflateGetDictionary deflateResetKeep gzclose_r gzfread gzopen gzseek gzwrite inflateGetDictionary inflateReset2"),
  "libandroid.so": words(
    "ASensorManager_getSensorList AAsset_read AConfiguration_getSmallestScreenWidthDp AFont_getFontFilePath AInputTransferToken_fromJava AMotionEvent_getHistoricalToolMinor ANativeWindow_unlockAndPost ASensor_getFifoReservedEventCount ASurfaceTexture_updateTexImage ASystemFontIterator_open",
  ),
  "libmediandk.so": words(
    "AMediaDrm_isCryptoSchemeSupported AMediaCodecCryptoInfo_getMode AMediaCodec_dequeueOutputBuffer AMediaCodec_setInputSurface AMediaDataSource_setClose AMediaDrm_openSession AMediaExtractor_advance AMediaExtractor_seekTo AMediaFormat_getSize AMediaMuxer_getTrackCount",
  ),
  "libxml2.so": words(
    "xmlParseFile xmlCanonicPath xmlFreeDocElementContent xmlMemBlocks xmlParsePITarget xmlSAXDefaultVersion xmlTextConcat xmlThrDefLineNumbersDefaultValue xmlUCSIsSupplementalMathematicalOperators xmlXPathNextAncestorOrSelf",
  ),
  "libbinder_ndk.so": words(
    "AParcel_create AIBinder_Class_setOnDump AIBinder_getExtension AIBinder_unlinkToDeath AParcel_readInt32Array AParcel_writeChar APersistableBundle_delete APersistableBundle_getPersistableBundleKeys APersistableBundle_writeToParcel AStatus_fromExceptionCode",
  ),
  "libcamera2ndk.so": words(
    "ACameraManager_create ACameraCaptureSession_captureV2 ACameraCaptureSession_logicalCamera_captureV2 ACameraCaptureSession_setRepeatingRequest ACameraCaptureSession_updateSharedOutput ACameraDevice_createCaptureSession ACameraManager_delete ACameraManager_openCamera ACameraManager_unregisterExtendedAvailabilityCallback ACameraMetadata_getAllTags",
  ),
  "libaaudio.so": words(
    "AAudio_createStreamBuilder AAudioStreamBuilder_setAttributionTag AAudioStreamBuilder_setDirection AAudioStreamBuilder_setPerformanceMode AAudioStreamBuilder_setUsage AAudioStream_getContentType AAudioStream_getFramesWritten AAudioStream_getSamplesPerFrame AAudioStream_getXRunCount AAudioStream_requestPause",
  ),
};

export const IOS_FUNCTIONS: Record<string, string[]> = {
  "libcommonCrypto.dylib": words(
    "CC_SHA256 CCBigNumCompareI CCBigNumToData CCCKGGetShareSize CCCryptorGCMEncrypt CCDigestBlockSize CCECCryptorGetPublicKeyFromPrivateKey CCHmacOutputSizeFromRef CCRSAGetCRTComponentsSizes CC_SHA1_Final",
  ),
  Security: words(
    "SecItemAdd SecBase64Encode2 SecCertificateGetDeveloperIDDate SecCmsMessageIsContentEmpty SecCreateCFErrorWithXPCObject SecKeyCreate SecOTRSessionCreateRemote SecPolicyCreateAppleSoftwareSigning SecRKCreateRecoveryKeyString SecTrustGetKeychainsAllowed",
  ),
  "libsqlite3.dylib": words(
    "sqlite3_open sqlite3_bind_parameter_count sqlite3_column_database_name sqlite3_csv_init sqlite3_free_filename sqlite3_mutex_free sqlite3_result_blob64 sqlite3_snapshot_get sqlite3_strlike sqlite3_value_text16",
  ),
  "libz.1.dylib": words("crc32 deflateGetDictionary deflateReset gzclearerr gzeof gzgetc_ gzputs gzungetc inflateCodesUsed inflateInit_"),
  "libxml2.2.dylib": words(
    "xmlParseFile xmlCatalogGetDefaults xmlFreeProp xmlModuleSymbol xmlParseEnumerationType xmlSAX2InternalSubset xmlStreamWantsAnyNode xmlThrDefBufferAllocScheme xmlUCSIsSupplementalMathematicalOperators xmlXPathNextPrecedingSibling",
  ),
  CFNetwork: words(
    "CFHTTPMessageCreateRequest CFHTTPAuthenticationRequiresUserNameAndPassword CFHTTPMessageApplyCredentials CFNetDiagnosticCopyNetworkStatusPassively CFNetServiceMonitorCreate CFNetworkProxyCredentialCreateWithCredential CFURLConnectionHalt CFURLDownloadCreateWithResumeData CFURLRequestCreateMutable CFURLResponseConnectionIsCellular",
  ),
  SystemConfiguration: words(
    "SCNetworkReachabilityCreateWithName SCDynamicStoreCopyKeyList SCLog SCNetworkConnectionCanTunnelAddress SCNetworkInterfaceAdvisoryCopyInterfaceNames SCNetworkInterfaceGetTypeID SCNetworkReachabilityCreateWithAddress SCNetworkSetCopyCurrent SCPreferencesPathKeyCreate SCUserPreferencesCopyStartOptions",
  ),
  CoreText: words(
    "CTFontCreateWithName CTFontCopyCharacterSetOfDefaultCascadeListForSystemUIFonts CTFontCreateCopyForKnownUrduSequences CTFontDescriptorGetContentSizeCategoryFromIndex CTFontGetGlyphWithName CTFontHasFeatureWithTypeAndSelector CTFrameDraw CTLineCreateWithAttributedString CTParagraphStyleSetCompositionLanguage CTRunGetTypeID",
  ),
  "libcompression.dylib": words(
    "compression_encode_buffer compression_encode_scratch_buffer_size compression_stream_identify_algorithm compression_stream_reinit cosl_codec_map cosl_model_update cosmix_codec_map cosmix_model_update yzip_image_decode yzip_image_get_plane_descriptor",
  ),
  "libsystem_dnssd.dylib": words(
    "DNSServiceResolve DNSServiceAttrFree DNSServiceAttributeDeallocate DNSServiceBrowse DNSServiceEnumerateDomains DNSServiceGetProperty DNSServiceQueryRecordEx DNSServiceRegister DNSServiceResolveEx DNSServiceSleepKeepalive",
  ),
};
