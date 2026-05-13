import mongoose from "mongoose";

/**
 * `User` is stored on the default (main) Mongo connection; `Post` / `Story` / `FeedPost`
 * live on `feedDB`. Populate must use the main connection's User model.
 */
export function populateMainUser(path, select) {
    const User = mongoose.models.User;
    if (!User) {
        throw new Error("[crossDbPopulate] User model must be registered before feed queries.");
    }
    return { path, model: User, select };
}

export function mainUserModel() {
    const User = mongoose.models.User;
    if (!User) {
        throw new Error("[crossDbPopulate] User model must be registered before feed queries.");
    }
    return User;
}
