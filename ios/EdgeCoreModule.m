#import <React/RCTBridgeModule.h>

@interface RCT_EXTERN_MODULE(EdgeCoreModule, NSObject)
RCT_EXTERN_METHOD(damageAccountDatabases:(NSString *)mode
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
@end
